// Production cost figures per run from what the run posted (E6-R12, plan step 9 PR-9.M1; GET
// /reports/production-cost-summary and the glSummary of GET /inventory/production-runs/:id):
// - material and packaging = the value the run's active Out movements took out of the book
//   (−value_delta), split by the item unit: kg, ton and kuintal are material on the kg basis
//   (utils/massUnits.ts toKg), any other unit (karung, pcs, sak) is packaging (owner default #10);
// - main output and by-products = the value their active In movements put in (value_delta), with kg
//   through toKg, so 2 ton of rice is 2.000 kg and a karung output weighs nothing;
// - conversion = credit − debit of the run's active ledger rows in its journals JV-<run number>[-R<n>]
//   on an account mapped to PRODUCTION_CONVERSION now (matched by id) or on a line the posting wrote
//   as the conversion credit (CONVERSION_LINE_TEXT), so a run posted before a remap of the role keeps
//   its credit; not the run's cost rows: before E6-R7 a manual HPP shrank the credit below the cost
//   rows, and the report shows what the GL holds. Rows of May-Sep 2026 reclassed to 5.12 by SQL carry
//   an older line text and follow the mapping only.
// Nothing is re-priced at today's average, so a June run opened in October still shows June's values.
// Aggregation is SQL GROUP BY per run and item; money stays Decimal until the response.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { systemAccounts } from '../systemAccounts';
import { documentNetsSql } from '../ledger/ledgerQueries';
import { toKg } from '../../utils/massUnits';
import { CONVERSION_LINE_TEXT } from '../production/productionPosting';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** Half-open report window from reportRange (utils/businessDate.ts). */
export interface ProductionCostRange {
  gte: Date;
  lt: Date;
}

/** Posted figures of one production run. */
export interface RunCostFigures {
  runId: string;
  runNumber: string;
  date: Date;
  /** The run has a main output line (Output, not a by-product). */
  hasMainOutput: boolean;
  mainOutputNames: string[];
  byproductNames: string[];
  /** Warehouses of the main output In movements; of the by-products without a main output; else of the inputs. */
  warehouses: Array<{ id: string; name: string }>;
  /** Active In/Out movements read. 0 for a cancelled run or a run that moved no stock. */
  movementCount: number;
  /** Raw quantity of every input line, whatever its unit (OEE, legacy readers). */
  inputQty: Decimal;
  /** kg of the inputs in a mass unit. */
  inputKg: Decimal;
  /** Value out of the inputs in a mass unit. */
  materialValue: Decimal;
  /** Value out of the inputs in another unit (karung, pcs): packaging, kept apart (#10). */
  packagingValue: Decimal;
  mainQty: Decimal;
  mainKg: Decimal;
  /** Quantity of main outputs in a unit that is not a mass unit (pcs, karung): they have no kg. */
  mainNonMassQty: Decimal;
  mainValue: Decimal;
  byproductQty: Decimal;
  byproductKg: Decimal;
  byproductValue: Decimal;
  /** Net credit on the PRODUCTION_CONVERSION accounts in the run's active journals. */
  conversionCredit: Decimal;
}

interface RunRow { id: string; run_number: string; date: Date }
interface LineRow { run_id: string; name: string; is_main: boolean }
interface MovementRow {
  run_id: string;
  type: 'In' | 'Out';
  unit: string | null;
  is_main: boolean;
  warehouse_ids: string[] | null;
  qty: Prisma.Decimal;
  value: Prisma.Decimal;
  n: number;
}

const ZERO = new Decimal(0);
const dec = (v: Prisma.Decimal | string | null): Decimal => new Decimal(v == null ? 0 : v.toString());

async function runsInRange(db: Db, r: ProductionCostRange): Promise<RunRow[]> {
  return db.$queryRaw<RunRow[]>`
    SELECT pr.id, pr.run_number, pr.date
      FROM production_runs pr
     WHERE NOT pr.is_cancelled AND pr.date >= ${r.gte} AND pr.date < ${r.lt}
     ORDER BY pr.date, pr.run_number`;
}

async function runsById(db: Db, ids: string[]): Promise<RunRow[]> {
  return db.$queryRaw<RunRow[]>`
    SELECT pr.id, pr.run_number, pr.date FROM production_runs pr WHERE pr.id = ANY(${ids}::text[])`;
}

/** Output item names per run: main outputs and by-products (ByProduct lines or flagged outputs). */
async function outputLines(db: Db, ids: string[]): Promise<LineRow[]> {
  return db.$queryRaw<LineRow[]>`
    SELECT DISTINCT i.production_run_id AS run_id, ii.name,
           (i.line_type = 'Output' AND NOT i.is_by_product) AS is_main
      FROM production_run_items i
      JOIN inventory_items ii ON ii.id = i.item_id
     WHERE i.production_run_id = ANY(${ids}::text[]) AND i.line_type <> 'Input'
     ORDER BY 1, 2`;
}

/** Active In/Out movements per run, item and side; an In of an item on a main output line is main. */
async function movementSums(db: Db, ids: string[]): Promise<MovementRow[]> {
  return db.$queryRaw<MovementRow[]>`
    SELECT sm.reference_id AS run_id, sm.movement_type::text AS type, ii.unit,
           (sm.movement_type = 'In' AND EXISTS (
              SELECT 1 FROM production_run_items i
               WHERE i.production_run_id = sm.reference_id AND i.item_id = sm.item_id
                 AND i.line_type = 'Output' AND NOT i.is_by_product)) AS is_main,
           array_agg(DISTINCT sm.warehouse_id) FILTER (WHERE sm.warehouse_id IS NOT NULL) AS warehouse_ids,
           SUM(sm.quantity) AS qty,
           SUM(CASE WHEN sm.movement_type = 'Out' THEN -sm.value_delta ELSE sm.value_delta END) AS value,
           COUNT(*)::int AS n
      FROM stock_movements sm
      JOIN inventory_items ii ON ii.id = sm.item_id
     WHERE sm.reference_id = ANY(${ids}::text[]) AND NOT sm.is_cancelled
       AND sm.movement_type IN ('In', 'Out')
     GROUP BY sm.reference_id, sm.movement_type, sm.item_id, ii.unit, 4`;
}

/**
 * Net conversion credit per run from its journals JV-<run>[-R<n>] (active rows only). Driven from the
 * requested runs: the base number by equality and the revisions by a range, both on the unique
 * entry_number index, then each journal's net (ledgerQueries.documentNetsSql) through
 * (reference_type, reference_id).
 */
async function conversionCredits(db: Db, ids: string[], accountIds: string[]): Promise<Map<string, Decimal>> {
  if (ids.length === 0) return new Map();
  const conversionNet = documentNetsSql({}, {}, [
    Prisma.sql`ale.reference_type = 'JournalEntry' AND ale.reference_id = je.id`,
    Prisma.sql`(ale.account_id = ANY(${accountIds}::text[]) OR ale.description LIKE ${`${CONVERSION_LINE_TEXT}:%`})`,
  ]);
  const rows = await db.$queryRaw<Array<{ run_id: string; amount: Prisma.Decimal }>>`
    SELECT pr.id AS run_id, -SUM(doc.net) AS amount
      FROM production_runs pr
      CROSS JOIN LATERAL (SELECT 'JV-' || pr.run_number AS base) b
      JOIN journal_entries je
        ON je.entry_number = b.base
        OR (je.entry_number > b.base || '-R' AND je.entry_number < b.base || '-S'
            AND left(je.entry_number, length(b.base) + 2) = b.base || '-R'
            AND substr(je.entry_number, length(b.base) + 3) ~ '^[0-9]+$')
      CROSS JOIN LATERAL (${conversionNet}) doc
     WHERE pr.id = ANY(${ids}::text[])
     GROUP BY pr.id`;
  return new Map(rows.map((r) => [r.run_id, dec(r.amount)]));
}

async function warehouseNames(db: Db, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<Array<{ id: string; name: string }>>`
    SELECT w.id, w.name FROM warehouses w WHERE w.id = ANY(${ids}::text[])`;
  return new Map(rows.map((w) => [w.id, w.name]));
}

function emptyFigures(run: RunRow): RunCostFigures {
  return {
    runId: run.id, runNumber: run.run_number, date: run.date,
    hasMainOutput: false, mainOutputNames: [], byproductNames: [], warehouses: [], movementCount: 0,
    inputQty: ZERO, inputKg: ZERO, materialValue: ZERO, packagingValue: ZERO,
    mainQty: ZERO, mainKg: ZERO, mainNonMassQty: ZERO, mainValue: ZERO, byproductQty: ZERO, byproductKg: ZERO, byproductValue: ZERO,
    conversionCredit: ZERO,
  };
}

/** Adds one movement group to the run's figures (a new object; the input is not changed). */
function withMovement(f: RunCostFigures, m: MovementRow): RunCostFigures {
  const qty = dec(m.qty);
  const value = dec(m.value);
  const kg = toKg(m.unit, qty);
  const counted = { ...f, movementCount: f.movementCount + m.n };
  if (m.type === 'Out') {
    return kg
      ? { ...counted, inputQty: f.inputQty.plus(qty), inputKg: f.inputKg.plus(kg), materialValue: f.materialValue.plus(value) }
      : { ...counted, inputQty: f.inputQty.plus(qty), packagingValue: f.packagingValue.plus(value) };
  }
  if (m.is_main) {
    return {
      ...counted,
      mainQty: f.mainQty.plus(qty),
      mainKg: f.mainKg.plus(kg ?? 0),
      mainNonMassQty: kg ? f.mainNonMassQty : f.mainNonMassQty.plus(qty),
      mainValue: f.mainValue.plus(value),
    };
  }
  return {
    ...counted,
    byproductQty: f.byproductQty.plus(qty),
    byproductKg: f.byproductKg.plus(kg ?? 0),
    byproductValue: f.byproductValue.plus(value),
  };
}

/** The warehouses that place the run: main output In, else by-product In, else the inputs. */
function warehouseIdsOf(movements: MovementRow[]): string[] {
  const pick = (rows: MovementRow[]) => [...new Set(rows.flatMap((m) => m.warehouse_ids ?? []))].sort();
  const main = pick(movements.filter((m) => m.type === 'In' && m.is_main));
  if (main.length) return main;
  const inbound = pick(movements.filter((m) => m.type === 'In'));
  return inbound.length ? inbound : pick(movements);
}

/** Rows per run id, in one pass (no per-run scan of every row). */
function groupByRun<T extends { run_id: string }>(rows: T[]): Map<string, T[]> {
  const byRun = new Map<string, T[]>();
  for (const row of rows) byRun.set(row.run_id, [...(byRun.get(row.run_id) ?? []), row]);
  return byRun;
}

async function figuresOf(db: Db, runs: RunRow[]): Promise<RunCostFigures[]> {
  if (runs.length === 0) return [];
  const ids = runs.map((r) => r.id);
  const conversionIds = await systemAccounts.getAccountIds('PRODUCTION_CONVERSION');
  // One after the other: the caller may pass a transaction, whose connection runs one query at a time.
  const lines = await outputLines(db, ids);
  const movements = await movementSums(db, ids);
  const conversion = await conversionCredits(db, ids, conversionIds);
  const names = await warehouseNames(db, [...new Set(movements.flatMap((m) => m.warehouse_ids ?? []))]);
  const movementsByRun = groupByRun(movements);
  const linesByRun = groupByRun(lines);
  return runs.map((run) => {
    const own = movementsByRun.get(run.id) ?? [];
    const ownLines = linesByRun.get(run.id) ?? [];
    const base: RunCostFigures = {
      ...emptyFigures(run),
      hasMainOutput: ownLines.some((l) => l.is_main),
      mainOutputNames: ownLines.filter((l) => l.is_main).map((l) => l.name),
      byproductNames: ownLines.filter((l) => !l.is_main).map((l) => l.name),
      warehouses: warehouseIdsOf(own).map((id) => ({ id, name: names.get(id) ?? '-' })),
      conversionCredit: conversion.get(run.id) ?? ZERO,
    };
    return own.reduce(withMovement, base);
  });
}

/** Posted figures of every run not cancelled dated in the window, by date and run number. */
export async function productionRunCostsInRange(db: Db, range: ProductionCostRange): Promise<RunCostFigures[]> {
  return figuresOf(db, await runsInRange(db, range));
}

/** Posted figures of one run (its detail), null when there is no such run. */
export async function productionRunCost(db: Db, runId: string): Promise<RunCostFigures | null> {
  const [figures] = await figuresOf(db, await runsById(db, [runId]));
  return figures ?? null;
}
