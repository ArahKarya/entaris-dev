// Loaded HPP block of GET /inventory/dashboard/production (E6-R13, M-28, plan step 9 PR-9.M2), from
// the runs of the period that stored a computedHpp. Pure; money stays Decimal until the response.
// - The net loaded cost of a run = material + input-side + output-side costs − by-product value.
// - avgLoadedHppPerKg = Σ net cost / Σ kg of main output over every run of the period on the kg basis,
//   before perProduct is cut to its top five: the old divider summed only the five largest products,
//   so seven SKUs of 10.000 kg at 100 jt read 12.500/kg instead of 10.000/kg. The kg basis is the
//   production cost report's predicate (productionCostSummaryResponse.ts onKgBasis, also used by the
//   daily report): kg of input, kg of main output, no main output in pcs or karung (toKg, owner
//   default #10). Other runs stay in the Rp totals but not in the per-kg figure; null (not 0) when no
//   run of the period is on the kg basis.
// - Main outputs are the Output lines that are not by-products (isByProduct = false); inputs are
//   the Input lines.
import Decimal from 'decimal.js';
import { toKg } from '../../utils/massUnits';
import { onKgBasis } from './productionCostSummaryResponse';

export interface LoadedHppRun {
  id: string;
  computedHpp: Decimal.Value;
  totalMaterialCost: Decimal.Value | null;
  totalCostInputSide: Decimal.Value | null;
  totalCostOutputSide: Decimal.Value | null;
  totalByproductValue: Decimal.Value | null;
  /** Input and Output lines; main outputs are Output with isByProduct = false. */
  items: ReadonlyArray<LoadedHppLine>;
}

export interface LoadedHppLine {
  lineType: string;
  isByProduct: boolean;
  itemId: string;
  quantity: Decimal.Value;
  item: { code: string; name: string; unit: string };
}

export interface LoadedHppProduct {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  runs: number;
  /** Main output quantity in the item's own unit. */
  totalQty: number;
  avgComputedHpp: number;
  latestComputedHpp: number;
}

export interface LoadedHppSummary {
  /** The five products with the largest main output quantity. */
  perProduct: LoadedHppProduct[];
  totalMaterialCost: number;
  totalCostInputSide: number;
  totalCostOutputSide: number;
  totalByproductValue: number;
  totalLoadedHpp: number;
  /** Net loaded cost per kg of main output of the runs on the kg basis; null when none is. */
  avgLoadedHppPerKg: number | null;
  runsWithHppCount: number;
  /** kg of main output behind avgLoadedHppPerKg (every product, not only the top five). */
  totalMainKg: number;
  /** Runs counted in avgLoadedHppPerKg. */
  runsOnKgBasis: number;
}

const TOP_PRODUCTS = 5;
const ZERO = new Decimal(0);
const dec = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
const money = (d: Decimal): number => Number(d.toFixed(2));

const netCost = (r: LoadedHppRun): Decimal =>
  dec(r.totalMaterialCost).plus(dec(r.totalCostInputSide)).plus(dec(r.totalCostOutputSide)).minus(dec(r.totalByproductValue));

const isMainOutput = (l: LoadedHppLine) => l.lineType === 'Output' && !l.isByProduct;
const mainLines = (r: LoadedHppRun) => r.items.filter(isMainOutput);

/** kg of main output when the run is on the kg basis (onKgBasis), else null. */
function mainKgOf(r: LoadedHppRun): Decimal | null {
  const kgOf = (l: LoadedHppLine) => toKg(l.item.unit, l.quantity);
  const inputKg = r.items.filter((l) => l.lineType === 'Input').reduce((s, l) => s.plus(kgOf(l) ?? ZERO), ZERO);
  const main = mainLines(r);
  const mainKg = main.reduce((s, l) => s.plus(kgOf(l) ?? ZERO), ZERO);
  const mainNonMassQty = main.filter((l) => kgOf(l) == null).reduce((s, l) => s.plus(l.quantity), ZERO);
  return onKgBasis({ inputKg, mainKg, mainNonMassQty }) ? mainKg : null;
}

interface ProductAcc {
  line: LoadedHppLine;
  runs: number;
  qty: Decimal;
  qtyTimesHpp: Decimal;
  latestHpp: Decimal;
}

/** Weighted (by main output quantity) computedHpp per product, largest five; runs are oldest first. */
function topProducts(runs: ReadonlyArray<LoadedHppRun>): LoadedHppProduct[] {
  const byItem = new Map<string, ProductAcc>();
  for (const r of runs) {
    const hpp = dec(r.computedHpp);
    for (const line of mainLines(r)) {
      const qty = dec(line.quantity);
      if (qty.lte(0)) continue;
      const prev = byItem.get(line.itemId);
      byItem.set(line.itemId, {
        line,
        runs: (prev?.runs ?? 0) + 1,
        qty: (prev?.qty ?? ZERO).plus(qty),
        qtyTimesHpp: (prev?.qtyTimesHpp ?? ZERO).plus(qty.times(hpp)),
        latestHpp: hpp,
      });
    }
  }
  return [...byItem.values()]
    .sort((a, b) => b.qty.comparedTo(a.qty))
    .slice(0, TOP_PRODUCTS)
    .map((p) => ({
      itemId: p.line.itemId,
      itemCode: p.line.item.code,
      itemName: p.line.item.name,
      unit: p.line.item.unit,
      runs: p.runs,
      totalQty: Number(p.qty.toFixed(3)),
      avgComputedHpp: p.qty.gt(0) ? money(p.qtyTimesHpp.div(p.qty)) : 0,
      latestComputedHpp: money(p.latestHpp),
    }));
}

/** The loaded HPP block from the period's runs with a computedHpp, given oldest first. */
export function loadedHppSummary(runs: ReadonlyArray<LoadedHppRun>): LoadedHppSummary {
  const total = (pick: (r: LoadedHppRun) => Decimal.Value | null) => runs.reduce((s, r) => s.plus(dec(pick(r))), ZERO);
  let kgNet = ZERO;
  let kgMain = ZERO;
  let onKg = 0;
  for (const r of runs) {
    const kg = mainKgOf(r);
    if (kg == null) continue;
    kgNet = kgNet.plus(netCost(r));
    kgMain = kgMain.plus(kg);
    onKg += 1;
  }
  return {
    perProduct: topProducts(runs),
    totalMaterialCost: money(total((r) => r.totalMaterialCost)),
    totalCostInputSide: money(total((r) => r.totalCostInputSide)),
    totalCostOutputSide: money(total((r) => r.totalCostOutputSide)),
    totalByproductValue: money(total((r) => r.totalByproductValue)),
    totalLoadedHpp: money(runs.reduce((s, r) => s.plus(netCost(r)), ZERO)),
    avgLoadedHppPerKg: kgMain.gt(0) ? money(kgNet.div(kgMain)) : null,
    runsWithHppCount: runs.length,
    totalMainKg: Number(kgMain.toFixed(3)),
    runsOnKgBasis: onKg,
  };
}
