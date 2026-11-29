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
 */

/** Error code (400): a per-quantity conversion cost has no line in a mass unit to charge. */
export const PRODUCTION_BASIS_NO_MASS = 'PRODUCTION_BASIS_NO_MASS';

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
  /** CR PRODUCTION_CONVERSION: a positive difference up to the conversion cost total. */
  toConversion: number;
  /** CR COGS: the rest of a positive difference. */
  toCogs: number;
  /** DR COGS: a negative difference (production loss). */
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
  hppOverridden: boolean;
  /** By-product NRV exceeded the total cost, so the HPP was clamped to 0 (the caller logs it). */
  clampedNegativeNumerator: boolean;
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

interface LoadedHpp {
  computedHpp: Decimal | null;
  hppOverridden: boolean;
  clampedNegativeNumerator: boolean;
}

/**
 * Loaded HPP per unit of main output: an override (>= 0) verbatim, else (material + costs −
 * by-product NRV) / main qty. A negative numerator (NRV above total cost) would give a negative
 * HPP and corrupt the main output's WAC and GL, so it is clamped to 0 and flagged.
 */
function loadedHpp(hppOverride: number | null | undefined, numerator: Decimal, mainOutputQty: Decimal): LoadedHpp {
  if (hppOverride != null && hppOverride >= 0) {
    return { computedHpp: new Decimal(hppOverride), hppOverridden: true, clampedNegativeNumerator: false };
  }
  if (!mainOutputQty.gt(0)) return { computedHpp: null, hppOverridden: false, clampedNegativeNumerator: false };
  if (numerator.lt(0)) return { computedHpp: ZERO, hppOverridden: false, clampedNegativeNumerator: true };
  return { computedHpp: numerator.div(mainOutputQty).toDecimalPlaces(UNIT_COST_DP), hppOverridden: false, clampedNegativeNumerator: false };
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
 * output-minus-input difference goes up to the conversion cost total to CR PRODUCTION_CONVERSION
 * (PSAK 14), the rest to CR COGS, and a production loss to DR COGS.
 */
function journalPlanOf(inputLines: CostedInputLine[], outputLines: CostedOutputLine[], conversionTotal: Decimal): ProductionJournalPlan {
  const positive = (lines: ReadonlyArray<{ totalValue: number }>): JournalPlanLine[] =>
    lines.flatMap((l, index) => (l.totalValue > 0 ? [{ index, amount: l.totalValue }] : []));
  const inputCredits = positive(inputLines);
  const outputDebits = positive(outputLines);
  const totalIn = sum(inputCredits.map((l) => new Decimal(l.amount)));
  const totalOut = sum(outputDebits.map((l) => new Decimal(l.amount)));
  const diff = totalOut.minus(totalIn).toDecimalPlaces(2).toNumber();
  const { toConversion, toCogs } = splitProductionDiff(diff, conversionTotal.toDecimalPlaces(2).toNumber());
  return { diff, inputCredits, outputDebits, toConversion, toCogs, loss: diff < 0 ? Math.abs(diff) : 0 };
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

  const numerator = totalMaterialCost.plus(totalCostInputSide).plus(totalCostOutputSide).minus(totalByproductValue);
  const hpp = loadedHpp(input.hppOverride, numerator, mainOutputQtyDec);
  const outputLines = input.outputs.map((o) => costOutput(o, hpp.computedHpp, basisInputKg));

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
    ...hpp,
    journalPlan: journalPlanOf(inputLines, outputLines, totalCostInputSide.plus(totalCostOutputSide)),
  };
}
