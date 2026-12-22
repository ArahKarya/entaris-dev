// Production section of GET /reports/daily (E6-R13, M-30, plan step 9 PR-9.M2): the runs of one
// business day with their inputs, main outputs and by-products, and the day's totals in kg.
// - By-products are listed: lineType 'ByProduct' (every run since the production line writer) and
//   the older 'Output' rows flagged isByProduct, both marked isByProduct.
// - Quantities are kg through toKg (utils/massUnits.ts): kg, ton and kuintal count; karung, pcs and
//   other units stay out of every kg sum (owner default #10).
// - avgYield = Σ kg of main output / Σ kg of input over the runs on the kg basis (kg in, kg of main
//   output, every main output in kg), through the production cost report's own predicate
//   (productionCostSummaryResponse.ts onKgBasis), so a run without a yield is not counted as 0% and a
//   large run weighs more than a small one. null when no run of the day has a yield.
// Quantities stay Decimal until the response.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { toKg } from '../../utils/massUnits';
import { onKgBasis } from './productionCostSummaryResponse';

type Db = Pick<Prisma.TransactionClient, 'productionRun'>;

export interface DailyProductionLine {
  lineType: string;
  isByProduct: boolean;
  quantity: Decimal.Value;
  item: { name: string; unit: string };
}

export interface DailyProductionRunRow {
  runNumber: string;
  date: Date;
  yieldPct: Decimal.Value | null;
  items: ReadonlyArray<DailyProductionLine>;
}

interface LineOut {
  itemName: string;
  quantity: number;
  unit: string;
}

export interface DailyProductionRun {
  runNumber: string;
  date: Date;
  inputs: LineOut[];
  /** Main outputs first, then by-products (isByProduct: true). */
  outputs: Array<LineOut & { isByProduct: boolean }>;
  /** The yield the run stored at posting (kg of main output / kg of input), null without kg. */
  yieldPct: number | null;
  inputKg: number;
  outputKg: number;
  byProductKg: number;
}

export interface DailyProduction {
  runs: DailyProductionRun[];
  summary: {
    totalRuns: number;
    /** kg of every input line in a mass unit. */
    totalInputKg: number;
    /** kg of every main output line in a mass unit (by-products not included). */
    totalOutputKg: number;
    totalByProductKg: number;
    /** Weighted: Σ kg main output / Σ kg input of the runs on the kg basis, 2 decimals; null without one. */
    avgYield: number | null;
    /** Runs counted in avgYield. */
    runsWithYield: number;
  };
}

const ZERO = new Decimal(0);
const kg = (d: Decimal): number => Number(d.toFixed(3));

const isInput = (l: DailyProductionLine) => l.lineType === 'Input';
const isByProduct = (l: DailyProductionLine) => l.lineType === 'ByProduct' || (l.lineType === 'Output' && l.isByProduct);
const isMainOutput = (l: DailyProductionLine) => l.lineType === 'Output' && !l.isByProduct;

const kgOf = (lines: ReadonlyArray<DailyProductionLine>): Decimal =>
  lines.reduce((s, l) => s.plus(toKg(l.item.unit, l.quantity) ?? ZERO), ZERO);

const lineOut = (l: DailyProductionLine): LineOut => ({
  itemName: l.item.name,
  quantity: Number(new Decimal(l.quantity).toFixed(3)),
  unit: l.item.unit,
});

interface RunKg {
  input: Decimal;
  main: Decimal;
  byProduct: Decimal;
  /** kg in, kg of main output and no main output in another unit. */
  onKgBasis: boolean;
}

function runKg(items: ReadonlyArray<DailyProductionLine>): RunKg {
  const main = items.filter(isMainOutput);
  const input = kgOf(items.filter(isInput));
  const mainKg = kgOf(main);
  const mainNonMassQty = main
    .filter((l) => toKg(l.item.unit, l.quantity) == null)
    .reduce((s, l) => s.plus(l.quantity), ZERO);
  return {
    input,
    main: mainKg,
    byProduct: kgOf(items.filter(isByProduct)),
    onKgBasis: onKgBasis({ inputKg: input, mainKg, mainNonMassQty }),
  };
}

/** The production section from the day's active runs (pure). */
export function buildDailyProduction(rows: ReadonlyArray<DailyProductionRunRow>): DailyProduction {
  const perRun = rows.map((r) => ({ row: r, kg: runKg(r.items) }));
  const sum = (pick: (k: RunKg) => Decimal, only: (k: RunKg) => boolean = () => true) =>
    perRun.filter((p) => only(p.kg)).reduce((s, p) => s.plus(pick(p.kg)), ZERO);
  const basis = (k: RunKg) => k.onKgBasis;
  const yieldInput = sum((k) => k.input, basis);
  const yieldMain = sum((k) => k.main, basis);

  return {
    runs: perRun.map(({ row, kg: k }) => ({
      runNumber: row.runNumber,
      date: row.date,
      inputs: row.items.filter(isInput).map(lineOut),
      outputs: [
        ...row.items.filter(isMainOutput).map((l) => ({ ...lineOut(l), isByProduct: false })),
        ...row.items.filter(isByProduct).map((l) => ({ ...lineOut(l), isByProduct: true })),
      ],
      yieldPct: row.yieldPct == null ? null : Number(row.yieldPct),
      inputKg: kg(k.input),
      outputKg: kg(k.main),
      byProductKg: kg(k.byProduct),
    })),
    summary: {
      totalRuns: rows.length,
      totalInputKg: kg(sum((k) => k.input)),
      totalOutputKg: kg(sum((k) => k.main)),
      totalByProductKg: kg(sum((k) => k.byProduct)),
      avgYield: yieldInput.gt(0) ? Number(yieldMain.div(yieldInput).times(100).toFixed(2)) : null,
      runsWithYield: perRun.filter((p) => p.kg.onKgBasis).length,
    },
  };
}

/** The production section of one business day ([gte, lt) from businessDayRange). */
export async function dailyProduction(db: Db, day: { gte: Date; lt: Date }): Promise<DailyProduction> {
  const rows = await db.productionRun.findMany({
    where: { date: day, isCancelled: false },
    select: {
      runNumber: true,
      date: true,
      yieldPct: true,
      items: {
        select: { lineType: true, isByProduct: true, quantity: true, item: { select: { name: true, unit: true } } },
      },
    },
    orderBy: [{ date: 'asc' }, { runNumber: 'asc' }],
  });
  return buildDailyProduction(rows);
}
