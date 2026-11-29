import Decimal from 'decimal.js';

/**
 * Build the production_run_items rows persisted for a posted run (submit and
 * edit share it). Every line carries the production warehouse the run's
 * stock movements used, so the PDF "Gudang Produksi" and the edit prefill
 * can read it from the lines. Prices and yields come from computeProductionCosting: an input line's
 * unit_price is the unit cost the value ledger took it out at, and a line that picked a batch
 * stores that same cost in batch_unit_cost: the batch traces the quantity, it never values it
 * (E6-R3, PR-6.9).
 */

export interface RunLineBatchSnapshot {
  sourceMovementId: string | null;
}

export interface RunLineOutputCosting {
  /** Resolved price (typed or back-filled from the loaded HPP), null when unpriced. */
  persistedUnitPrice: number | null;
  /** The main output price was typed, not back-filled. */
  priceIsManual?: boolean;
  /** Main output kg over input kg (E6-R5); null for by-products and lines not in a mass unit. */
  yieldPct: number | null;
}

export interface BuildRunLinesArgs {
  runId: string;
  warehouseId: string;
  inputs: ReadonlyArray<{ itemId: string; quantity: number }>;
  outputs: ReadonlyArray<{ itemId: string; quantity: number; isByProduct?: boolean }>;
  /** Batch picked per input, same order as `inputs`. */
  batchSnapshots: ReadonlyArray<RunLineBatchSnapshot>;
  /** Ledger cost per input, same order as `inputs` (costing.inputLines). */
  inputCosting: ReadonlyArray<{ unitCost: number }>;
  /** Costing per output, same order as `outputs`. */
  outputCosting: ReadonlyArray<RunLineOutputCosting>;
}

const NO_BATCH: RunLineBatchSnapshot = { sourceMovementId: null };

export function buildProductionRunLineItems(args: BuildRunLinesArgs) {
  const { runId, warehouseId } = args;
  const inputLines = args.inputs.map((inp, idx) => {
    const snapshot = args.batchSnapshots[idx] ?? NO_BATCH;
    const unitCost = args.inputCosting[idx]?.unitCost ?? null;
    return {
      productionRunId: runId,
      itemId: inp.itemId,
      warehouseId,
      lineType: 'Input',
      quantity: inp.quantity,
      unitPrice: unitCost,
      yieldPct: null as number | null,
      isByProduct: false,
      sourceMovementId: snapshot.sourceMovementId,
      batchUnitCost: snapshot.sourceMovementId ? unitCost : null,
    };
  });
  const outputLines = args.outputs.map((o, idx) => {
    const costing = args.outputCosting[idx];
    return {
      productionRunId: runId,
      itemId: o.itemId,
      warehouseId,
      lineType: o.isByProduct ? 'ByProduct' : 'Output',
      quantity: o.quantity,
      unitPrice: costing?.persistedUnitPrice ?? null,
      yieldPct: costing?.yieldPct ?? null,
      isByProduct: o.isByProduct ?? false,
      priceIsManual: !o.isByProduct && (costing?.priceIsManual ?? false),
    };
  });
  return [...inputLines, ...outputLines];
}

/** The old main output lines an edit compares the incoming prices against. */
export interface OldOutputLine {
  itemId: string;
  lineType: string;
  isByProduct: boolean;
  unitPrice: number | null;
  priceIsManual: boolean;
}

/** Tolerance of the back-fill comparison: the stored price has 2 decimals, the HPP 4. */
export const BACKFILL_PRICE_TOLERANCE = 0.005;

/**
 * An edit form that was prefilled from the stored lines sends the back-filled HPP back as if it
 * were typed, which would freeze it. A main output price equal (within the tolerance) to the old
 * run's computed HPP, on a matching old line that was not typed, is dropped so the new HPP
 * refills it. Old and new lines match per item, then by order among that item's main outputs.
 * By-product lines and lines without a match are untouched.
 */
export function dropBackfilledOutputPrices<T extends { itemId: string; unitPrice?: number | null; isByProduct?: boolean }>(
  outputs: ReadonlyArray<T>,
  oldLines: ReadonlyArray<OldOutputLine>,
  oldComputedHpp: number | null,
): T[] {
  if (oldComputedHpp == null) return [...outputs];
  const oldByItem = new Map<string, OldOutputLine[]>();
  for (const l of oldLines) {
    if (l.lineType !== 'Output' || l.isByProduct) continue;
    oldByItem.set(l.itemId, [...(oldByItem.get(l.itemId) ?? []), l]);
  }
  const seen = new Map<string, number>();
  return outputs.map((o) => {
    if (o.isByProduct) return o;
    const nth = seen.get(o.itemId) ?? 0;
    seen.set(o.itemId, nth + 1);
    const old = oldByItem.get(o.itemId)?.[nth];
    if (!old || old.priceIsManual || o.unitPrice == null) return o;
    return new Decimal(o.unitPrice).minus(oldComputedHpp).abs().lte(BACKFILL_PRICE_TOLERANCE) ? { ...o, unitPrice: null } : o;
  });
}

/** A stored Decimal (Prisma), a string or a number. */
type Numeric = string | number | { toString(): string };

/** What an edit compares to tell a header-only edit from one that changes the run's value. */
export interface RunValueSnapshot {
  date: Date;
  lines: ReadonlyArray<{
    itemId: string;
    lineType: string;
    quantity: Numeric;
    unitPrice: Numeric | null;
    isByProduct: boolean;
    priceIsManual: boolean;
    sourceMovementId: string | null;
    warehouseId: string | null;
  }>;
  costs: ReadonlyArray<{
    standardId: string | null;
    description: string;
    costSide: string;
    basis: string;
    rate: Numeric;
    costAccountId: string | null;
  }>;
  hppManualOverride: boolean;
  computedHpp: Numeric | null;
  costTotals?: StoredCostTotals | null;
}

export interface RunValueSubmission {
  date: Date;
  warehouseId: string;
  inputs: ReadonlyArray<{ itemId: string; quantity: number; sourceMovementId?: string | null }>;
  /** After dropBackfilledOutputPrices, so a back-filled price reads as not typed. */
  outputs: ReadonlyArray<{ itemId: string; quantity: number; unitPrice?: number | null; isByProduct?: boolean }>;
  costs?: ReadonlyArray<{
    standardId?: string | null;
    description: string;
    costSide: string;
    basis: string;
    rate: number;
    costAccountId?: string | null;
  }>;
  hppOverride?: number | null;
}

const num = (v: Numeric | null | undefined): string => new Decimal(v == null ? 0 : v.toString()).toString();

export interface CostKeyLine {
  standardId?: string | null;
  description: string;
  costSide: string;
  basis: string;
  rate: Numeric;
  costAccountId?: string | null;
}

/** A cost line as one comparable key: an edit that sends a stored line back unchanged keeps it. */
export const costLineKey = (c: CostKeyLine): string =>
  `${c.standardId ?? ''}|${c.description}|${c.costSide}|${c.basis}|${num(c.rate)}|${c.costAccountId ?? ''}`;

/** Lines and costs as sorted keys: the stored line order is not the submitted one. */
function sortedKeys(keys: string[]): string {
  return [...keys].sort().join('\n');
}

/**
 * True when an edit leaves everything the run's stock and journal are costed from as stored: the
 * date, the production warehouse, every input (item, quantity, batch), every output (item,
 * quantity, by-product, a typed price or none, the by-product value), every cost line and the HPP
 * override. Such an edit (machine, shift, notes, OEE times, processes) keeps the posted effects:
 * reversing and reposting them would re-receive the output at the edit's book and move value
 * between COGS and stock with no economic event. Exact: any difference counts as a value edit.
 */
export function runValueUnchanged(stored: RunValueSnapshot, next: RunValueSubmission): boolean {
  if (stored.date.getTime() !== next.date.getTime()) return false;
  const storedLines = stored.lines.map((l) => {
    if (l.lineType === 'Input') return `I|${l.itemId}|${num(l.quantity)}|${l.sourceMovementId ?? ''}|${l.warehouseId ?? ''}`;
    if (l.isByProduct) return `B|${l.itemId}|${num(l.quantity)}|${num(l.unitPrice)}|${l.warehouseId ?? ''}`;
    return `O|${l.itemId}|${num(l.quantity)}|${l.priceIsManual ? num(l.unitPrice) : '-'}|${l.warehouseId ?? ''}`;
  });
  const wh = next.warehouseId;
  const nextLines = [
    ...next.inputs.map((l) => `I|${l.itemId}|${num(l.quantity)}|${l.sourceMovementId ?? ''}|${wh}`),
    ...next.outputs.map((o) => {
      if (o.isByProduct) return `B|${o.itemId}|${num(o.quantity)}|${num(o.unitPrice)}|${wh}`;
      const typed = o.unitPrice != null && o.unitPrice > 0;
      return `O|${o.itemId}|${num(o.quantity)}|${typed ? num(o.unitPrice) : '-'}|${wh}`;
    }),
  ];
  if (sortedKeys(storedLines) !== sortedKeys(nextLines)) return false;
  if (sortedKeys(stored.costs.map(costLineKey)) !== sortedKeys((next.costs ?? []).map(costLineKey))) return false;
  return manualValuationUnchanged(stored, next);
}

const isMainOutput = (l: { lineType: string; isByProduct: boolean }) => l.lineType === 'Output' && !l.isByProduct;

/** The cost totals a run stored (production_runs.total_*), from which its computed HPP can be redone. */
export interface StoredCostTotals {
  totalMaterialCost: Numeric | null;
  totalCostInputSide: Numeric | null;
  totalCostOutputSide: Numeric | null;
  totalByproductValue: Numeric | null;
}

export interface StoredValuation {
  lines: ReadonlyArray<Pick<RunValueSnapshot['lines'][number], 'itemId' | 'lineType' | 'quantity' | 'unitPrice' | 'isByProduct' | 'priceIsManual'>>;
  hppManualOverride: boolean;
  computedHpp: Numeric | null;
  /** Without them (runs from before the loaded HPP) a stored override cannot be told from typed prices. */
  costTotals?: StoredCostTotals | null;
}

const HPP_MATCH = new Decimal('0.000001');

/**
 * Whether the stored computed HPP was an override: it differs from (material + costs − NRV) / main
 * qty redone from the stored totals (productionCosting.ts). An override equal to that HPP values the
 * outputs the same, so it reads as none. Null when the totals are not stored.
 */
function storedOverride(stored: StoredValuation): boolean | null {
  const t = stored.costTotals;
  if (!t || stored.computedHpp == null) return null;
  const parts = [t.totalMaterialCost, t.totalCostInputSide, t.totalCostOutputSide, t.totalByproductValue];
  if (parts.some((p) => p == null)) return null;
  const mainQty = stored.lines.filter(isMainOutput).reduce((sum, l) => sum.plus(num(l.quantity)), new Decimal(0));
  if (!mainQty.gt(0)) return null;
  const [material, inputSide, outputSide, byproduct] = parts.map((p) => new Decimal(num(p)));
  const formula = material!.plus(inputSide!).plus(outputSide!).minus(byproduct!).div(mainQty).toDecimalPlaces(6);
  return formula.minus(num(stored.computedHpp)).abs().gt(HPP_MATCH);
}

/**
 * True when a submission values the main outputs by hand exactly as the run stored: the same typed
 * main prices and the same HPP override (or none). hpp_manual_override is set by an override or a
 * typed price (E6-R7); with typed lines stored, an override is told apart by redoing the computed
 * HPP from the stored totals (storedOverride). An override sent equal to the stored HPP gives the
 * same values either way. Without the totals, a dropped override counts as unchanged only when no
 * main output was back-filled. An edit that keeps the valuation needs no new reason or
 * production.hpp_override (like a stored cost line sent back unchanged, E6-R6).
 */
export function manualValuationUnchanged(
  stored: StoredValuation,
  next: Pick<RunValueSubmission, 'outputs' | 'hppOverride'>,
): boolean {
  const storedMain = stored.lines.filter(isMainOutput);
  const storedTyped = storedMain.filter((l) => l.priceIsManual).map((l) => `${l.itemId}|${num(l.unitPrice)}`);
  const nextTyped = next.outputs
    .filter((o) => !o.isByProduct && o.unitPrice != null && o.unitPrice > 0)
    .map((o) => `${o.itemId}|${num(o.unitPrice)}`);
  if (sortedKeys(storedTyped) !== sortedKeys(nextTyped)) return false;
  const overridden = next.hppOverride != null && next.hppOverride >= 0;
  if (!stored.hppManualOverride) return !overridden;
  if (overridden) return num(next.hppOverride) === num(stored.computedHpp);
  // Stored manual, no override sent now: unchanged when the stored HPP was not an override.
  const had = storedOverride(stored);
  if (had !== null) return !had;
  return storedTyped.length > 0 && storedMain.every((l) => l.priceIsManual);
}
