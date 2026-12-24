import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import {
  replayValueRows,
  replayWeightedAverage,
  sortMovementsForReplay,
  type ReplayMovement,
  type ValueReplayRow,
} from '../../utils/weightedAverageReplay';
import { UNIT_COST_DP, VALUE_DP } from '../inventory/inventoryValueMath';
import { legacyLiveBlend } from '../inventory/manualMovementAudit';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { batchUnitCosts } from '../inventory/inventoryLedger';

type Tx = Prisma.TransactionClient;

/**
 * Read-only findings of production runs behind scripts/repair/e6-*.ts. Nothing here writes;
 * corrections go through journals the accountant approves.
 *
 * Batch-costed runs (E6-R3, PR-6.9): before the value ledger a production input picked from a batch
 * was valued at the client's batch cost (else the batch's own cost), not at the average. Each
 * active run input that links a batch is listed with the cost it went out at, the batch cost, and
 * the average replayed over the item's active rows posted before it (the one replay in
 * utils/weightedAverageReplay.ts, with the blend rule of the live code at the time,
 * legacyLiveBlend). `difference` = quantity x (unit cost − replayed average): what the input
 * over- (> 0) or under-credited (< 0) the item's inventory account. Runs posted on the value ledger
 * go out at the book value: a difference there is rounding, or a Revaluation row this replay does not
 * read. `postedAt` tells them apart from the old ones (before the item's ValuationBaseline row).
 */

/** Below this per-unit gap the input counts as valued at the average (rows before PR-6.4a were stored at 2 dp). */
const COST_TOLERANCE = new Decimal('0.005');

export interface BatchCostRow extends ReplayMovement {
  movementNumber: string;
  date: Date;
  itemId: string;
  /** The production run (reference_id) and its number, set on the run's input rows. */
  runId: string | null;
  runNumber: string | null;
  /** The picked batch of a run input, null on every other row. */
  sourceMovementId: string | null;
  totalValue: string;
}

export interface BatchCostFinding {
  runId: string;
  runNumber: string;
  movementId: string;
  movementNumber: string;
  date: Date;
  itemId: string;
  sourceMovementId: string;
  quantity: string;
  unitCost: string;
  totalValue: string;
  /** The average replayed over the item's rows before the input, 6 dp. */
  replayedAverage: string;
  /** quantity x (unit cost − replayed average), 2 dp; 0.00 within the tolerance. */
  difference: string;
  note: string;
}

const isBatchInput = (r: BatchCostRow) => r.movementType === 'Out' && r.runId !== null && r.sourceMovementId !== null;

/** Batch-linked run inputs of one item's active rows (pure), compared with the replay of the rows before each. */
export function batchCostFindings(rows: readonly BatchCostRow[]): BatchCostFinding[] {
  const sorted = sortMovementsForReplay(rows);
  const out: BatchCostFinding[] = [];
  sorted.forEach((row, index) => {
    if (!isBatchInput(row)) return;
    const replay = replayWeightedAverage(sorted.slice(0, index), { fallbackAverageCost: 0, blends: legacyLiveBlend });
    const average = new Decimal(replay.averageCost);
    const unitCost = new Decimal(row.unitCost.toString());
    const gap = unitCost.minus(average);
    const difference = gap.abs().lt(COST_TOLERANCE) ? new Decimal(0) : new Decimal(row.quantity.toString()).mul(gap);
    out.push({
      runId: row.runId!,
      runNumber: row.runNumber ?? '',
      movementId: row.id,
      movementNumber: row.movementNumber,
      date: row.date,
      itemId: row.itemId,
      sourceMovementId: row.sourceMovementId!,
      quantity: row.quantity.toString(),
      unitCost: row.unitCost.toString(),
      totalValue: row.totalValue,
      replayedAverage: average.toFixed(UNIT_COST_DP),
      difference: difference.toDecimalPlaces(2).toFixed(2),
      note: !replay.hasCostedInbound
        ? 'no costed inbound before the input (stock may predate its movements)'
        : difference.isZero() ? 'at the replayed average' : 'unit cost differs from the replayed average',
    });
  });
  return out;
}

export interface BatchCostRunReport extends BatchCostFinding {
  itemCode: string;
  /** The account the item's stock posts to (inventoryAccountFor). */
  accountId: string | null;
  /** The batch cost as the picker shows it today (batchUnitCosts), 6 dp. */
  batchUnitCost: string;
  /** When the input was posted (created_at), which can be on another day than its date. */
  postedAt: Date;
}

/** Every active production input that picked a batch, oldest first. */
export async function findBatchCostRuns(db: Tx): Promise<BatchCostRunReport[]> {
  const inputs = await db.stockMovement.findMany({
    where: { referenceType: 'ProductionRun', isCancelled: false, movementType: 'Out', sourceMovementId: { not: null } },
    select: { itemId: true },
    distinct: ['itemId'],
  });
  const itemIds = inputs.map((r) => r.itemId);
  if (itemIds.length === 0) return [];

  const rows = await db.stockMovement.findMany({
    where: { isCancelled: false, itemId: { in: itemIds } },
    select: {
      id: true, movementNumber: true, date: true, itemId: true, movementType: true, quantity: true, unitCost: true,
      totalValue: true, createdAt: true, referenceType: true, referenceId: true, referenceNumber: true, sourceMovementId: true,
    },
  });
  const byItem = new Map<string, BatchCostRow[]>();
  for (const r of rows) {
    const run = r.referenceType === 'ProductionRun';
    byItem.set(r.itemId, [...(byItem.get(r.itemId) ?? []), {
      ...r,
      quantity: r.quantity.toString(),
      unitCost: r.unitCost.toString(),
      totalValue: r.totalValue.toString(),
      runId: run ? r.referenceId : null,
      runNumber: run ? r.referenceNumber : null,
      sourceMovementId: run ? r.sourceMovementId : null,
    }]);
  }
  const findings = [...byItem.values()].flatMap(batchCostFindings);
  const postedAt = new Map(rows.map((r) => [r.id, r.createdAt]));

  const items = await db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, accountId: true } });
  const itemById = new Map(items.map((i) => [i.id, i]));
  const accountByItem = new Map<string, string | null>();
  for (const i of items) accountByItem.set(i.id, await inventoryAccountFor(db, i));
  const batches = await db.stockMovement.findMany({
    where: { id: { in: [...new Set(findings.map((f) => f.sourceMovementId))] } },
    select: { id: true, quantity: true, unitCost: true, totalValue: true, valueDelta: true },
  });
  const batchCosts = await batchUnitCosts(db, batches);

  return findings
    .map((f) => ({
      ...f,
      itemCode: itemById.get(f.itemId)?.code ?? '',
      accountId: accountByItem.get(f.itemId) ?? null,
      batchUnitCost: (batchCosts.get(f.sourceMovementId) ?? new Decimal(0)).toFixed(UNIT_COST_DP),
      postedAt: postedAt.get(f.movementId)!,
    }))
    .sort((x, y) => x.date.getTime() - y.date.getTime() || x.movementNumber.localeCompare(y.movementNumber));
}

// ---------------------------------------------------------------------------------------------
// Production output used before a cancel or edit (E6-R10, PR-6.12)
// ---------------------------------------------------------------------------------------------

/*
 * Before PR-6.12 a cancel or edit took a run's output back at its own value even when goods of the
 * item had gone out since, so what the output changed in the value of those goods stayed in COGS.
 * Each cancelled output row of a run (an inbound row; an edit cancels the old rows too) that no
 * true-up row adjusts is checked: when goods of the item went out between the row and its cancel,
 * the true-up the cancel missed is estimated with the value replay (replayValueRows, the replay of
 * utils/weightedAverageReplay.ts) as the difference of two replays of the item's active rows from
 * no stock: without the output, and with it in at its time and taken back exactly at its cancel.
 * + means the book is short of that value (DR inventory / CR COGS would correct it). The cancel time
 * is the row's updated_at (the cancel is its last write). Rows the replay cannot value are listed
 * with a note.
 */

const QTY_TOLERANCE = new Decimal('0.0005');
const OUTBOUND = new Set(['Out', 'AdjustmentOut']);

/** A cancelled production output row, with the time it was cancelled. */
export interface CancelledOutputRow extends ValueReplayRow {
  cancelledAt: Date;
}

export interface OutputUsedEstimate {
  /** Quantity of the item that went out between the output and its cancel. */
  outboundInWindow: string;
  /** The true-up the cancel missed, 2 dp (+ into the book); null when the replay cannot value it. */
  estimatedTrueUp: string | null;
  note: string;
}

/**
 * The estimate for one cancelled output against the item's active rows (pure), or null when no goods
 * of the item went out between the output and its cancel (the exact reversal was right).
 */
export function estimateOutputUsed(
  active: readonly ValueReplayRow[],
  output: CancelledOutputRow,
  currentStock: Decimal.Value,
): OutputUsedEstimate | null {
  const windowQty = active
    .filter((r) => OUTBOUND.has(r.movementType) && r.createdAt > output.createdAt && r.createdAt < output.cancelledAt)
    .reduce((sum, r) => sum.plus(r.quantity), new Decimal(0));
  if (windowQty.isZero()) return null;
  const opening = { stock: new Decimal(0), value: new Decimal(0), average: new Decimal(0) };
  // The exact take-back of the legacy cancel: the row's quantity and value out, at its cancel time.
  const takenBack: ValueReplayRow = {
    ...output,
    id: `${output.id}:cancel`,
    movementType: 'In',
    quantity: new Decimal(output.quantity).negated(),
    valueDelta: new Decimal(output.valueDelta).negated(),
    createdAt: output.cancelledAt,
  };
  try {
    const without = replayValueRows(active, opening);
    const withOutput = replayValueRows([...active, output, takenBack], opening);
    const explained = without.stock.minus(currentStock).abs().lte(QTY_TOLERANCE);
    const trueUp = without.value.minus(withOutput.value).toDecimalPlaces(VALUE_DP);
    const what = trueUp.isZero() ? 'goods went out before the cancel at no value difference' : 'goods went out before the cancel';
    return {
      outboundInWindow: windowQty.toString(),
      estimatedTrueUp: trueUp.toFixed(VALUE_DP),
      note: explained ? what : `${what}; the movement history does not explain the current stock, estimate only`,
    };
  } catch {
    return { outboundInWindow: windowQty.toString(), estimatedTrueUp: null, note: 'the value replay cannot value this item (stock on hand below 0 value)' };
  }
}

export interface OutputUsedReport extends OutputUsedEstimate {
  movementId: string;
  movementNumber: string;
  itemId: string;
  itemCode: string;
  runId: string;
  runNumber: string;
  /** 'cancelled' (the run) or 'edited' (the run stands; this row was replaced). */
  runState: 'cancelled' | 'edited';
  quantity: string;
  valueDelta: string;
  postedAt: Date;
  cancelledAt: Date;
}

export interface OrphanProductionMovement {
  movementId: string;
  movementNumber: string;
  itemId: string;
  movementType: string;
  referenceId: string | null;
  referenceNumber: string | null;
  isCancelled: boolean;
}

export interface ProductionOutputUsedResult {
  findings: OutputUsedReport[];
  /** Production movements whose run no longer exists: reported, never reversed through a document. */
  orphans: OrphanProductionMovement[];
}

const valueRowSelect = {
  id: true, movementNumber: true, movementType: true, quantity: true, valueDelta: true, createdAt: true,
  referenceType: true, referenceId: true,
  adjustsMovement: { select: { isCancelled: true, referenceType: true, referenceId: true } },
} as const;

type LoadedValueRow = Prisma.StockMovementGetPayload<{ select: typeof valueRowSelect }>;

/** A loaded row as the value replay reads it; a settlement row of an earlier cancel as replayItemValue marks it. */
function toValueRow(r: LoadedValueRow): ValueReplayRow {
  return {
    id: r.id, movementNumber: r.movementNumber, movementType: r.movementType, createdAt: r.createdAt,
    quantity: r.quantity.toString(), valueDelta: r.valueDelta.toString(),
    settlement: r.movementType === 'Revaluation' && r.adjustsMovement?.isCancelled === true
      && r.adjustsMovement.referenceType === r.referenceType && r.adjustsMovement.referenceId === r.referenceId,
  };
}

/** Every cancelled production output whose item went out before the cancel, oldest first, and the orphan production movements. */
export async function findProductionOutputUsed(db: Tx): Promise<ProductionOutputUsedResult> {
  const production = await db.stockMovement.findMany({
    where: { referenceType: 'ProductionRun' },
    select: {
      id: true, movementNumber: true, itemId: true, movementType: true, quantity: true, valueDelta: true,
      createdAt: true, updatedAt: true, isCancelled: true, referenceId: true, referenceNumber: true,
    },
  });
  const runIds = [...new Set(production.flatMap((m) => (m.referenceId ? [m.referenceId] : [])))];
  const runs = await db.productionRun.findMany({ where: { id: { in: runIds } }, select: { id: true, runNumber: true, isCancelled: true } });
  const runById = new Map(runs.map((r) => [r.id, r]));
  const orphans = production
    .filter((m) => !m.referenceId || !runById.has(m.referenceId))
    .map((m) => ({
      movementId: m.id, movementNumber: m.movementNumber, itemId: m.itemId, movementType: m.movementType,
      referenceId: m.referenceId, referenceNumber: m.referenceNumber, isCancelled: m.isCancelled,
    }));

  const cancelledOutputs = production.filter((m) => m.isCancelled && (m.movementType === 'In' || m.movementType === 'AdjustmentIn')
    && m.referenceId && runById.has(m.referenceId));
  const trued = await db.stockMovement.findMany({
    where: { adjustsMovementId: { in: cancelledOutputs.map((m) => m.id) }, movementType: 'Revaluation', isCancelled: false },
    select: { adjustsMovementId: true },
  });
  const truedIds = new Set(trued.map((t) => t.adjustsMovementId));
  const outputs = cancelledOutputs.filter((m) => !truedIds.has(m.id));
  const itemIds = [...new Set(outputs.map((m) => m.itemId))];
  if (itemIds.length === 0) return { findings: [], orphans };

  const items = await db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, currentStock: true } });
  const itemById = new Map(items.map((i) => [i.id, i]));
  const findings: OutputUsedReport[] = [];
  for (const itemId of itemIds) {
    const active = (await db.stockMovement.findMany({ where: { itemId, isCancelled: false }, select: valueRowSelect })).map(toValueRow);
    const item = itemById.get(itemId);
    for (const m of outputs.filter((o) => o.itemId === itemId)) {
      const estimate = estimateOutputUsed(active, {
        id: m.id, movementNumber: m.movementNumber, movementType: m.movementType, createdAt: m.createdAt,
        quantity: m.quantity.toString(), valueDelta: m.valueDelta.toString(), cancelledAt: m.updatedAt,
      }, item?.currentStock.toString() ?? 0);
      if (!estimate) continue;
      const run = runById.get(m.referenceId!)!;
      findings.push({
        ...estimate,
        movementId: m.id, movementNumber: m.movementNumber, itemId, itemCode: item?.code ?? '',
        runId: run.id, runNumber: run.runNumber, runState: run.isCancelled ? 'cancelled' : 'edited',
        quantity: m.quantity.toString(), valueDelta: m.valueDelta.toString(), postedAt: m.createdAt, cancelledAt: m.updatedAt,
      });
    }
  }
  return {
    findings: findings.sort((x, y) => x.postedAt.getTime() - y.postedAt.getTime() || x.movementNumber.localeCompare(y.movementNumber)),
    orphans,
  };
}

// ---------------------------------------------------------------------------------------------
// Runs valued above their cost (E6-R7, PR-6.11a)
// ---------------------------------------------------------------------------------------------

/*
 * Before PR-6.11a an HPP override, a typed main output price and by-product NRV were taken as given,
 * so a run could put more value into stock than it took out plus its conversion cost; the excess was
 * credited to the conversion account up to the conversion total and the rest to COGS. Each active run
 * is compared from its own rows: cost = the value its inputs took out (−value_delta of its active Out
 * rows) + its stored conversion costs; output value = Σ value_delta of its active inbound rows.
 */

/** A run's own numbers, as findOutputAboveCost loads them. */
export interface RunCostRow {
  runId: string;
  runNumber: string;
  date: Date;
  hppManualOverride: boolean;
  /** Σ −value_delta of the run's active Out rows. */
  materialValue: Decimal.Value;
  /** Stored conversion cost totals (input and output side); null counts as 0. */
  conversionCost: Decimal.Value;
  /** Σ value_delta of the run's active inbound rows, main and by-product. */
  outputValue: Decimal.Value;
  /** Σ value_delta of the active inbound rows of its by-product lines. */
  byproductValue: Decimal.Value;
}

export interface OutputAboveCostFinding {
  runId: string;
  runNumber: string;
  date: Date;
  hppManualOverride: boolean;
  totalCost: string;
  outputValue: string;
  byproductValue: string;
  /** outputValue − totalCost, 2 dp (> 0: the value the run put into stock above its cost). */
  excess: string;
  nrvAboveCost: boolean;
  note: string;
}

/** Runs whose outputs carry more than their cost, or whose by-products alone do (pure). Rounding (< 0.01) is not listed. */
export function outputAboveCostFindings(rows: readonly RunCostRow[]): OutputAboveCostFinding[] {
  const out: OutputAboveCostFinding[] = [];
  for (const r of rows) {
    const totalCost = new Decimal(r.materialValue).plus(r.conversionCost);
    const outputValue = new Decimal(r.outputValue);
    const byproduct = new Decimal(r.byproductValue);
    const excess = outputValue.minus(totalCost).toDecimalPlaces(VALUE_DP);
    const nrvAboveCost = byproduct.gt(totalCost);
    if (!excess.gte('0.01') && !nrvAboveCost) continue;
    out.push({
      runId: r.runId,
      runNumber: r.runNumber,
      date: r.date,
      hppManualOverride: r.hppManualOverride,
      totalCost: totalCost.toFixed(VALUE_DP),
      outputValue: outputValue.toFixed(VALUE_DP),
      byproductValue: byproduct.toFixed(VALUE_DP),
      excess: excess.toFixed(VALUE_DP),
      nrvAboveCost,
      note: nrvAboveCost
        ? 'by-product NRV above the total cost'
        : r.hppManualOverride ? 'manual HPP above the cost' : 'typed output price above the cost',
    });
  }
  return out;
}

/** Every active run valued above its cost, oldest first. */
export async function findOutputAboveCost(db: Tx): Promise<OutputAboveCostFinding[]> {
  const runs = await db.productionRun.findMany({
    where: { isCancelled: false },
    select: {
      id: true, runNumber: true, date: true, hppManualOverride: true, totalCostInputSide: true, totalCostOutputSide: true,
      items: { where: { isByProduct: true }, select: { itemId: true } },
    },
  });
  if (runs.length === 0) return [];
  const movements = await db.stockMovement.findMany({
    where: { referenceType: 'ProductionRun', referenceId: { in: runs.map((r) => r.id) }, isCancelled: false },
    select: { referenceId: true, itemId: true, movementType: true, valueDelta: true },
  });
  const byRun = new Map<string, typeof movements>();
  for (const m of movements) byRun.set(m.referenceId!, [...(byRun.get(m.referenceId!) ?? []), m]);
  const rows: RunCostRow[] = runs.map((r) => {
    const own = byRun.get(r.id) ?? [];
    const byproductItems = new Set(r.items.map((i) => i.itemId));
    const inbound = own.filter((m) => m.movementType === 'In' || m.movementType === 'AdjustmentIn');
    const sumOf = (ms: typeof own) => ms.reduce((s, m) => s.plus(m.valueDelta.toString()), new Decimal(0));
    return {
      runId: r.id,
      runNumber: r.runNumber,
      date: r.date,
      hppManualOverride: r.hppManualOverride,
      materialValue: sumOf(own.filter((m) => m.movementType === 'Out')).negated(),
      conversionCost: new Decimal(r.totalCostInputSide?.toString() ?? 0).plus(r.totalCostOutputSide?.toString() ?? 0),
      outputValue: sumOf(inbound),
      byproductValue: sumOf(inbound.filter((m) => byproductItems.has(m.itemId))),
    };
  });
  return outputAboveCostFindings(rows).sort((x, y) => x.date.getTime() - y.date.getTime() || x.runNumber.localeCompare(y.runNumber));
}

/** An active inbound row of a run, with what it carries above the run's cost. */
export interface OutputExcess {
  runId: string;
  movementId: string;
  itemId: string;
  value: Decimal;
  excess: Decimal;
}

/**
 * Splits a run's excess over its output rows (pure), by the caps of today: by-products may carry up to the
 * whole cost, the main output what they leave of it. Rows of one kind share by value.
 */
export function splitOutputExcess(
  run: Pick<OutputAboveCostFinding, 'runId' | 'totalCost' | 'byproductValue'>,
  rows: readonly { movementId: string; itemId: string; isByproduct: boolean; value: Decimal.Value }[],
): OutputExcess[] {
  const leftForMain = Decimal.max(new Decimal(run.totalCost).minus(run.byproductValue), 0);
  return [true, false].flatMap((isByproduct) => {
    const own = rows.filter((r) => r.isByproduct === isByproduct && new Decimal(r.value).gt(0));
    const total = own.reduce((sum, r) => sum.plus(r.value), new Decimal(0));
    const excess = total.minus(isByproduct ? run.totalCost : leftForMain);
    if (excess.lt('0.01')) return [];
    return own.map(({ movementId, itemId, value }) => ({
      runId: run.runId, movementId, itemId, value: new Decimal(value), excess: excess.times(value).div(total),
    }));
  });
}

/** splitOutputExcess for the runs of findOutputAboveCost. */
export async function findOutputExcess(db: Tx, runs: readonly OutputAboveCostFinding[]): Promise<OutputExcess[]> {
  const runIds = runs.map((r) => r.runId);
  const byproducts = await db.productionRunItem.findMany({ where: { productionRunId: { in: runIds }, isByProduct: true }, select: { productionRunId: true, itemId: true } });
  const isByproduct = new Set(byproducts.map((b) => `${b.productionRunId}|${b.itemId}`));
  const rows = await db.stockMovement.findMany({
    where: { referenceType: 'ProductionRun', referenceId: { in: runIds }, isCancelled: false, movementType: { in: ['In', 'AdjustmentIn'] } },
    select: { id: true, itemId: true, referenceId: true, valueDelta: true }, orderBy: { id: 'asc' },
  });
  return runs.flatMap((run) => splitOutputExcess(run, rows.filter((r) => r.referenceId === run.runId).map((r) => ({
    movementId: r.id, itemId: r.itemId, isByproduct: isByproduct.has(`${run.runId}|${r.itemId}`), value: r.valueDelta.toString(),
  }))));
}
