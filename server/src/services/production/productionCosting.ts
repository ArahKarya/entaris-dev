import Decimal from 'decimal.js';
import { splitProductionDiff } from '../ledger/systemRoleAccounts';
import { UNIT_COST_DP } from '../inventory/inventoryValueMath';
import { BusinessError } from '../../utils/errors';
import { toKg } from '../../utils/massUnits';

/**
 * Production costing (E6-R1): the one home of the run's cost arithmetic. Pure, no database:
 * the caller takes the inputs out through the value ledger first (productionPosting.ts), passes the
 * value each one actually took out of the book, and posts the outputs and the journal from what this
 * returns. Submit and edit share it, so the back-fill rule for main output prices, the loaded HPP and
 * the journal plan exist only here.
 *
 * Conversion cost bases and the yield are in kg (E6-R5): every line converts its item's unit with
 * toKg (kg, ton, kuintal); a line in another unit (karung, pcs, sak) stays out of both. The raw
 * quantity sums stay for OEE and the HPP per unit of main output.
 *
 * Caps (E6-R7, owner decision step 6 #13): the outputs never carry more than the run cost. By-product
 * NRV above the total cost, an HPP override above the computed HPP, and typed main output prices
 * whose total exceeds the cost less the NRV are refused; what a manual valuation leaves below the
 * cost is the variance, debited to PRODUCTION_VARIANCE. The right and the reason a manual valuation
 * needs are checked by the caller (productionCostContext.ts assertManualHppAllowed).
 */

/** Error code (400): a per-quantity conversion cost has no line in a mass unit to charge. */
export const PRODUCTION_BASIS_NO_MASS = 'PRODUCTION_BASIS_NO_MASS';

/** Error code (400): an HPP override above the HPP computed from the run's cost. */
export const PRODUCTION_HPP_ABOVE_COST = 'PRODUCTION_HPP_ABOVE_COST';
/** Error code (400): typed main output prices worth more than the run cost less the by-product NRV. */
export const PRODUCTION_PRICE_ABOVE_COST = 'PRODUCTION_PRICE_ABOVE_COST';
/** Error code (400): by-product NRV above the run's total cost (no toll milling yet, owner decision #13). */
export const PRODUCTION_NRV_ABOVE_COST = 'PRODUCTION_NRV_ABOVE_COST';

/**
 * Half a cent per unit: a manual price typed at the computed HPP rounded to cents still passes. What
 * that rounding puts above the cost is a rounding rest of the journal (COGS), never a variance.
 */
export const MANUAL_PRICE_TOLERANCE = new Decimal('0.005');

/** The item unit of a line, as stored on the item master (free text). */
export interface CostingLineUnit {
  unit: string | null;
}

export interface CostingInputLine extends CostingLineUnit {
  quantity: number;
  /**
   * The value the input took out of stock: −valueDelta of its postOutbound row (E3-R6). Never a
   * preview at average x quantity, nor the picked batch's cost (E6-R3).
   */
  value: Decimal.Value;
}

export interface CostingOutputLine {
  quantity: number;
  unitPrice?: number | null;
  isByProduct?: boolean;
}

export interface CostingCostLine {
  standardId?: string | null;
  description: string;
  costSide: 'InputSide' | 'OutputSide';
  basis: 'InputQty' | 'OutputQty' | 'Fixed';
  rate: number;
  costAccountId?: string | null;
}

export interface ProductionCostingInput {
  inputs: ReadonlyArray<CostingInputLine>;
  outputs: ReadonlyArray<CostingOutputLine & CostingLineUnit>;
  costs?: ReadonlyArray<CostingCostLine>;
  hppOverride?: number | null;
}

export interface ResolvedCostLine extends CostingCostLine {
  /** kg of input (InputQty) or of main output (OutputQty), 1 for Fixed. */
  qtyBasis: Decimal;
  /** rate x qtyBasis, 4 dp. */
  totalAmount: Decimal;
}

export interface CostedInputLine {
  /** value / quantity, UNIT_COST_DP (the unit cost of the ledger row). */
  unitCost: number;
  /** The consumed value, 2 dp. */
  totalValue: number;
}

export interface CostedOutputLine {
  /** Unit cost the output enters stock at: by-product NRV, typed main price > 0, else the loaded HPP. */
  unitCost: number;
  /** quantity x unitCost, 2 dp. */
  totalValue: number;
  /** Loaded HPP for main outputs (null without one), the NRV for by-products. */
  unitCostLoaded: number | null;
  /** production_run_items.unit_price: the resolved price, null when nothing priced the line. */
  persistedUnitPrice: number | null;
  /** Main output: the price was typed (> 0), not back-filled with the loaded HPP. Always false for by-products. */
  priceIsManual: boolean;
  /** Main output kg over input kg, in percent; null for by-products and lines not in a mass unit. */
  yieldPct: number | null;
}

export interface JournalPlanLine {
  /** Index of the line in the input or output array. */
  index: number;
  /** Amount in rupiah (2 dp, > 0); zero-value lines are left out. */
  amount: number;
}

export interface ProductionJournalPlan {
  /** Σ output debits − Σ input credits (2 dp); its sign picks the accounts that must be mapped. */
  diff: number;
  /** CR per input, at its consumed value. */
  inputCredits: JournalPlanLine[];
  /** DR per output, at its received value. */
  outputDebits: JournalPlanLine[];
  /** CR PRODUCTION_CONVERSION: the full conversion cost total. */
  toConversion: number;
  /** DR PRODUCTION_VARIANCE: the cost a manual HPP or typed main price left out of the main outputs. */
  toVariance: number;
  /** CR COGS: a positive rounding rest. */
  toCogs: number;
  /** DR COGS: a negative rest (rounding, or a loss on a run without a main output). */
  loss: number;
}

export interface ProductionCosting {
  inputLines: CostedInputLine[];
  outputLines: CostedOutputLine[];
  resolvedCosts: ResolvedCostLine[];
  /** Raw quantity sums over every unit (OEE). */
  totalInputQty: number;
  totalMainOutputQty: number;
  byProductQty: number;
  /** Σ kg of the input lines in a mass unit: the InputQty basis. */
  basisInputKg: Decimal;
  /** Σ kg of the main output lines in a mass unit: the OutputQty basis. */
  basisMainOutputKg: Decimal;
  /** Main output kg over input kg, in percent (2 dp); null without input kg, without a main output in kg, or above 999.99. */
  yieldPct: number | null;
  totalMaterialCost: Decimal;
  totalCostInputSide: Decimal;
  totalCostOutputSide: Decimal;
  totalByproductValue: Decimal;
  /** Loaded HPP per unit of main output (UNIT_COST_DP); null when not overridden and no main output qty. */
  computedHpp: Decimal | null;
  /** An HPP override was given. */
  hppOverridden: boolean;
  /** An override or a typed main output price set the main outputs' value (production_runs.hpp_manual_override). */
  manualValuation: boolean;
  /** The variance when it is a lowered value: 0 up to what rounding a price typed at the computed HPP leaves. */
  loweredValue: Decimal;
  journalPlan: ProductionJournalPlan;
}

const ZERO = new Decimal(0);

function lineValue(quantity: number, unitCost: number): number {
  return new Decimal(quantity).mul(new Decimal(unitCost)).toDecimalPlaces(2).toNumber();
}

function costInput(i: CostingInputLine): CostedInputLine {
  const value = new Decimal(i.value).toDecimalPlaces(2);
  const quantity = new Decimal(i.quantity);
  return {
    unitCost: quantity.gt(0) ? value.div(quantity).toDecimalPlaces(UNIT_COST_DP).toNumber() : 0,
    totalValue: value.toNumber(),
  };
}

function sum(values: ReadonlyArray<Decimal>): Decimal {
  return values.reduce((s, v) => s.plus(v), ZERO);
}

/** Line kg, 0 for a line not in a mass unit. */
function kgOf(line: { quantity: number } & CostingLineUnit): Decimal {
  return toKg(line.unit, line.quantity) ?? ZERO;
}

/** Largest yield production_runs.yield_pct and production_run_items.yield_pct hold (numeric(5,2)). */
const MAX_STORED_YIELD_PCT = new Decimal('999.99');

/**
 * Kg yield in percent (2 dp). Null above the stored range: with an input line in another unit (a
 * Liter of water) left out of the kg basis, the main output can weigh more than ten times the
 * input kg, and that is not a yield the run can report.
 */
function yieldPctOf(outputKg: Decimal, inputKg: Decimal): number | null {
  const pct = outputKg.div(inputKg).mul(100).toDecimalPlaces(2);
  return pct.gt(MAX_STORED_YIELD_PCT) ? null : pct.toNumber();
}

function noMassBasisError(c: Pick<CostingCostLine, 'basis' | 'description'>): BusinessError {
  return new BusinessError(
    c.basis === 'InputQty'
      ? `Biaya '${c.description}' dihitung per kg bahan input, tetapi tidak ada bahan input bersatuan massa (kg, ton, kuintal). Pakai basis tetap atau item bersatuan massa.`
      : `Biaya '${c.description}' dihitung per kg hasil utama, tetapi tidak ada hasil utama bersatuan massa (kg, ton, kuintal). Pakai basis tetap atau item bersatuan massa.`,
    PRODUCTION_BASIS_NO_MASS,
  );
}

export interface MassBasisCheckInput {
  inputs: ReadonlyArray<{ quantity: number } & CostingLineUnit>;
  outputs: ReadonlyArray<{ quantity: number; isByProduct?: boolean } & CostingLineUnit>;
  costs?: ReadonlyArray<Pick<CostingCostLine, 'basis' | 'description'>>;
}

/**
 * The PRODUCTION_BASIS_NO_MASS check on its own, for the paths that queue a run for approval
 * before it is costed (draft post, edit request, resubmit): a request the approval would refuse
 * is refused when it is sent. Same rule as computeProductionCosting.
 */
export function assertCostBasesHaveMass(input: MassBasisCheckInput): void {
  const inputKg = sum(input.inputs.map(kgOf));
  const mainOutputKg = sum(input.outputs.filter((o) => !o.isByProduct).map(kgOf));
  for (const c of input.costs ?? []) {
    if (c.basis === 'InputQty' && !inputKg.gt(0)) throw noMassBasisError(c);
    if (c.basis === 'OutputQty' && !mainOutputKg.gt(0)) throw noMassBasisError(c);
  }
}

/**
 * Cost lines on their kg basis. A per-quantity line whose basis is 0 kg (only karung or pcs on
 * that side) is refused instead of costing 0: the rate is per kg, and nothing on the run is in kg.
 */
function resolveCosts(costs: ReadonlyArray<CostingCostLine>, inputKg: Decimal, mainOutputKg: Decimal): ResolvedCostLine[] {
  return costs.map((c) => {
    let qtyBasis: Decimal;
    if (c.basis === 'InputQty') qtyBasis = inputKg;
    else if (c.basis === 'OutputQty') qtyBasis = mainOutputKg;
    else qtyBasis = new Decimal(1); // Fixed: rate IS the total
    if (c.basis !== 'Fixed' && !qtyBasis.gt(0)) throw noMassBasisError(c);
    return { ...c, qtyBasis, totalAmount: new Decimal(c.rate).mul(qtyBasis).toDecimalPlaces(4) };
  });
}

const fmt = (d: Decimal, dp: number) => d.toFixed(dp);

/** HPP per unit of main output from the cost (UNIT_COST_DP); null without a main output qty. */
function formulaHppOf(numerator: Decimal, mainOutputQty: Decimal): Decimal | null {
  return mainOutputQty.gt(0) ? numerator.div(mainOutputQty).toDecimalPlaces(UNIT_COST_DP) : null;
}

/**
 * Loaded HPP per unit of main output: an override (>= 0), at most the computed HPP (within
 * MANUAL_PRICE_TOLERANCE), else (material + costs − by-product NRV) / main qty. Without a main
 * output the override has no line to value and is kept as given.
 */
function loadedHpp(hppOverride: number | null | undefined, formulaHpp: Decimal | null): Decimal | null {
  if (hppOverride == null || hppOverride < 0) return formulaHpp;
  const override = new Decimal(hppOverride);
  if (formulaHpp && override.gt(formulaHpp.plus(MANUAL_PRICE_TOLERANCE))) {
    throw new BusinessError(
      `HPP manual ${fmt(override, 2)} melebihi HPP hitungan sistem ${fmt(formulaHpp, 2)} per satuan hasil utama. HPP manual hanya boleh sama atau lebih rendah dari hitungan.`,
      PRODUCTION_HPP_ABOVE_COST,
    );
  }
  return override;
}

/** By-product NRV may carry at most the total cost (owner decision #13: no toll milling run yet). */
function assertNrvWithinCost(totalByproductValue: Decimal, totalCost: Decimal): void {
  if (!totalByproductValue.gt(totalCost)) return;
  throw new BusinessError(
    `Nilai produk samping (NRV) ${fmt(totalByproductValue, 2)} melebihi total biaya produksi ${fmt(totalCost, 2)}. Turunkan NRV produk samping.`,
    PRODUCTION_NRV_ABOVE_COST,
  );
}

/** A main output line whose price was typed (> 0), not left to the back-fill. */
export function isTypedMainPrice(o: Pick<CostingOutputLine, 'unitPrice' | 'isByProduct'>): boolean {
  return !o.isByProduct && o.unitPrice != null && o.unitPrice > 0;
}
const isTyped = isTypedMainPrice;

/** The run's main outputs are valued by hand: an HPP override, or a typed main output price. */
export function hasManualValuation(body: {
  hppOverride?: number | null;
  outputs: ReadonlyArray<Pick<CostingOutputLine, 'unitPrice' | 'isByProduct'>>;
}): boolean {
  return (body.hppOverride != null && body.hppOverride >= 0) || body.outputs.some(isTypedMainPrice);
}

/**
 * The variance of the main outputs: their value at the computed HPP (line by line, as the back-fill
 * rounds it) less the value they enter stock at. Typed prices may split the cost between outputs
 * unevenly, but their total may not exceed it (PRODUCTION_PRICE_ABOVE_COST); the half-cent tolerance
 * per unit priced by hand is rounding. Zero without a manual valuation.
 */
function mainOutputVariance(
  outputs: ReadonlyArray<CostingOutputLine>,
  lines: ReadonlyArray<CostedOutputLine>,
  formulaHpp: Decimal | null,
  overridden: boolean,
): { variance: Decimal; lowered: Decimal } {
  const main = outputs.map((o, i) => ({ o, line: lines[i]! })).filter(({ o }) => !o.isByProduct);
  const none = { variance: ZERO, lowered: ZERO };
  if (!formulaHpp || main.length === 0) return none;
  const typed = main.some(({ o }) => isTyped(o));
  if (!typed && !overridden) return none;
  const atCost = sum(main.map(({ o }) => new Decimal(lineValue(o.quantity, formulaHpp.toNumber()))));
  const actual = sum(main.map(({ line }) => new Decimal(line.totalValue)));
  const manualQty = sum(main.filter(({ o }) => overridden || isTyped(o)).map(({ o }) => new Decimal(o.quantity)));
  const rounding = manualQty.mul(MANUAL_PRICE_TOLERANCE).toDecimalPlaces(2, Decimal.ROUND_UP);
  const allowed = atCost.plus(manualQty.mul(MANUAL_PRICE_TOLERANCE)).toDecimalPlaces(2);
  if (typed && actual.gt(allowed)) {
    throw new BusinessError(
      `Total nilai hasil utama ${fmt(actual, 2)} melebihi biaya produksi dikurangi NRV produk samping ${fmt(atCost, 2)}. Harga hasil yang diketik hanya boleh sama atau lebih rendah dari hitungan.`,
      PRODUCTION_PRICE_ABOVE_COST,
    );
  }
  const variance = Decimal.max(atCost.minus(actual).toDecimalPlaces(2), 0);
  return { variance, lowered: variance.gt(rounding) ? variance : ZERO };
}

/** A main output line's kg over the input kg, in percent; null when either side has no kg or above the stored range. */
function lineYield(o: { quantity: number } & CostingLineUnit, inputKg: Decimal): number | null {
  const kg = toKg(o.unit, o.quantity);
  return kg && inputKg.gt(0) ? yieldPctOf(kg, inputKg) : null;
}

function costOutput(o: CostingOutputLine & CostingLineUnit, computedHpp: Decimal | null, inputKg: Decimal): CostedOutputLine {
  const hppNum = computedHpp ? computedHpp.toNumber() : 0;
  const explicitPrice = o.unitPrice;
  if (o.isByProduct) {
    const unitCost = explicitPrice ?? 0;
    return {
      unitCost,
      totalValue: lineValue(o.quantity, unitCost),
      unitCostLoaded: unitCost,
      persistedUnitPrice: explicitPrice ?? null,
      priceIsManual: false,
      yieldPct: null,
    };
  }
  // Main outputs without a typed price (> 0) are back-filled with the loaded HPP, so WAC and
  // the journal stay balanced. The persisted price stays null when the HPP is 0 or unknown.
  const typed = explicitPrice != null && explicitPrice > 0;
  const unitCost = typed ? explicitPrice : hppNum;
  return {
    unitCost,
    totalValue: lineValue(o.quantity, unitCost),
    unitCostLoaded: computedHpp ? hppNum : null,
    persistedUnitPrice: typed ? explicitPrice : (hppNum > 0 ? hppNum : null),
    priceIsManual: typed,
    yieldPct: lineYield(o, inputKg),
  };
}

/**
 * Journal plan: CR each input and DR each output at its value (zero-value lines left out); the
 * conversion cost total CR PRODUCTION_CONVERSION in full (PSAK 14), the variance DR
 * PRODUCTION_VARIANCE, and the rounding rest (or a loss) to COGS (splitProductionDiff).
 */
function journalPlanOf(
  inputLines: CostedInputLine[],
  outputLines: CostedOutputLine[],
  conversionTotal: Decimal,
  variance: Decimal,
): ProductionJournalPlan {
  const positive = (lines: ReadonlyArray<{ totalValue: number }>): JournalPlanLine[] =>
    lines.flatMap((l, index) => (l.totalValue > 0 ? [{ index, amount: l.totalValue }] : []));
  const inputCredits = positive(inputLines);
  const outputDebits = positive(outputLines);
  const totalIn = sum(inputCredits.map((l) => new Decimal(l.amount)));
  const totalOut = sum(outputDebits.map((l) => new Decimal(l.amount)));
  const diff = totalOut.minus(totalIn).toDecimalPlaces(2).toNumber();
  const split = splitProductionDiff(diff, conversionTotal.toDecimalPlaces(2).toNumber(), variance.toNumber());
  return { diff, inputCredits, outputDebits, ...split };
}

export function computeProductionCosting(input: ProductionCostingInput): ProductionCosting {
  const mainOutputs = input.outputs.filter((o) => !o.isByProduct);
  const byProducts = input.outputs.filter((o) => o.isByProduct);
  const totalInputQty = input.inputs.reduce((s, i) => s + i.quantity, 0);
  const totalMainOutputQty = mainOutputs.reduce((s, o) => s + o.quantity, 0);
  const mainOutputQtyDec = sum(mainOutputs.map((o) => new Decimal(o.quantity)));
  const basisInputKg = sum(input.inputs.map(kgOf));
  const basisMainOutputKg = sum(mainOutputs.map(kgOf));

  const inputLines = input.inputs.map(costInput);
  const totalMaterialCost = sum(inputLines.map((l) => new Decimal(l.totalValue)));

  const resolvedCosts = resolveCosts(input.costs ?? [], basisInputKg, basisMainOutputKg);
  const totalCostInputSide = sum(resolvedCosts.filter((c) => c.costSide === 'InputSide').map((c) => c.totalAmount));
  const totalCostOutputSide = sum(resolvedCosts.filter((c) => c.costSide === 'OutputSide').map((c) => c.totalAmount));
  const totalByproductValue = sum(byProducts.map((o) => new Decimal(o.quantity).mul(new Decimal(o.unitPrice ?? 0))));

  const totalCost = totalMaterialCost.plus(totalCostInputSide).plus(totalCostOutputSide);
  assertNrvWithinCost(totalByproductValue, totalCost);
  const formulaHpp = formulaHppOf(totalCost.minus(totalByproductValue), mainOutputQtyDec);
  const hppOverridden = input.hppOverride != null && input.hppOverride >= 0;
  const computedHpp = loadedHpp(input.hppOverride, formulaHpp);
  const outputLines = input.outputs.map((o) => costOutput(o, computedHpp, basisInputKg));
  const { variance, lowered } = mainOutputVariance(input.outputs, outputLines, formulaHpp, hppOverridden);

  return {
    inputLines,
    outputLines,
    resolvedCosts,
    totalInputQty,
    totalMainOutputQty,
    byProductQty: byProducts.reduce((s, o) => s + o.quantity, 0),
    basisInputKg,
    basisMainOutputKg,
    yieldPct: basisInputKg.gt(0) && basisMainOutputKg.gt(0) ? yieldPctOf(basisMainOutputKg, basisInputKg) : null,
    totalMaterialCost,
    totalCostInputSide,
    totalCostOutputSide,
    totalByproductValue,
    computedHpp,
    hppOverridden,
    manualValuation: hasManualValuation(input),
    loweredValue: lowered,
    journalPlan: journalPlanOf(inputLines, outputLines, totalCostInputSide.plus(totalCostOutputSide), variance),
  };
}
