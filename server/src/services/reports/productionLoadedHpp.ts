// Loaded HPP block of GET /inventory/dashboard/production (E6-R13, M-28, plan step 9 PR-9.M2), from
// the runs of the period that stored a computedHpp. Pure; money stays Decimal until the response.
// - The net loaded cost of a run = material + input-side + output-side costs − by-product value.
// - avgLoadedHppPerKg = Σ net cost / Σ kg of main output over every run of the period on the kg basis
//   (every main output in kg, ton or kuintal through toKg, owner default #10), before perProduct is
//   cut to its top five: the old divider summed only the five largest products, so seven SKUs of
//   10.000 kg at 100 jt read 12.500/kg instead of 10.000/kg. A run with a main output in pcs or
//   karung stays in the Rp totals but not in the per-kg figure (the production cost report rule).
// - Main outputs are the Output lines that are not by-products (isByProduct = false).
import Decimal from 'decimal.js';
import { toKg } from '../../utils/massUnits';

export interface LoadedHppRun {
  id: string;
  computedHpp: Decimal.Value;
  totalMaterialCost: Decimal.Value | null;
  totalCostInputSide: Decimal.Value | null;
  totalCostOutputSide: Decimal.Value | null;
  totalByproductValue: Decimal.Value | null;
  /** Main output lines (Output, isByProduct = false). */
  items: ReadonlyArray<{ itemId: string; quantity: Decimal.Value; item: { code: string; name: string; unit: string } }>;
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
  /** Net loaded cost per kg of main output of the runs on the kg basis; 0 when none is. */
  avgLoadedHppPerKg: number;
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

/** kg of main output, null when a main output line is not in a mass unit or there is no kg. */
function mainKgOf(r: LoadedHppRun): Decimal | null {
  let total = ZERO;
  for (const line of r.items) {
    const q = dec(line.quantity);
    if (q.lte(0)) continue;
    const kg = toKg(line.item.unit, q);
    if (kg == null) return null;
    total = total.plus(kg);
  }
  return total.gt(0) ? total : null;
}

interface ProductAcc {
  line: LoadedHppRun['items'][number];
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
    for (const line of r.items) {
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
    avgLoadedHppPerKg: kgMain.gt(0) ? money(kgNet.div(kgMain)) : 0,
    runsWithHppCount: runs.length,
    totalMainKg: Number(kgMain.toFixed(3)),
    runsOnKgBasis: onKg,
  };
}
