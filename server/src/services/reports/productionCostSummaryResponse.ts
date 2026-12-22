// Response shapes of GET /reports/production-cost-summary and the glSummary of GET
// /inventory/production-runs/:id from the posted run figures (productionCostSummary.ts). Pure.
// Legacy fields keep their names with a more correct meaning: inputKg and mainKg are kg (toKg, no
// raw sum of karung and kg), inputRp is every input's value out (material + packaging),
// rawMaterialPerKg is the material value out per kg of main output ("Nilai bahan keluar per kg",
// without packaging), conversionCostRp is the conversion account credit. A per-kg figure without a
// kg to divide by is null, not 0. Runs without a main output are their own rows and in the total.
import Decimal from 'decimal.js';
import type { RunCostFigures } from './productionCostSummary';

/** outputName of the rows of runs without a main output (withoutMainOutput: true). */
export const WITHOUT_MAIN_OUTPUT = 'Tanpa hasil utama';

interface Agg {
  runCount: number;
  inputKg: Decimal;
  materialValue: Decimal;
  packagingValue: Decimal;
  mainKg: Decimal;
  mainValue: Decimal;
  byproductKg: Decimal;
  byproductValue: Decimal;
  conversionCredit: Decimal;
}

const ZERO = new Decimal(0);
const money = (d: Decimal): number => Number(d.toFixed(2));
const kg = (d: Decimal): number => Number(d.toFixed(3));
const perKg = (value: Decimal, base: Decimal): number | null => (base.gt(0) ? Number(value.div(base).toFixed(2)) : null);
const pct = (part: Decimal, whole: Decimal): number | null =>
  (whole.gt(0) && part.gt(0) ? Number(part.div(whole).times(100).toFixed(2)) : null);

const EMPTY: Agg = {
  runCount: 0, inputKg: ZERO, materialValue: ZERO, packagingValue: ZERO, mainKg: ZERO, mainValue: ZERO,
  byproductKg: ZERO, byproductValue: ZERO, conversionCredit: ZERO,
};

function plus(a: Agg, f: RunCostFigures): Agg {
  return {
    runCount: a.runCount + 1,
    inputKg: a.inputKg.plus(f.inputKg),
    materialValue: a.materialValue.plus(f.materialValue),
    packagingValue: a.packagingValue.plus(f.packagingValue),
    mainKg: a.mainKg.plus(f.mainKg),
    mainValue: a.mainValue.plus(f.mainValue),
    byproductKg: a.byproductKg.plus(f.byproductKg),
    byproductValue: a.byproductValue.plus(f.byproductValue),
    conversionCredit: a.conversionCredit.plus(f.conversionCredit),
  };
}

function metrics(a: Agg) {
  return {
    inputKg: kg(a.inputKg),
    inputRp: money(a.materialValue.plus(a.packagingValue)),
    materialRp: money(a.materialValue),
    packagingRp: money(a.packagingValue),
    mainKg: kg(a.mainKg),
    mainRp: money(a.mainValue),
    byproductKg: kg(a.byproductKg),
    byproductRp: money(a.byproductValue),
    conversionCostRp: money(a.conversionCredit),
    yieldPct: pct(a.mainKg, a.inputKg),
    inputPerKg: perKg(a.materialValue, a.inputKg),
    rawMaterialPerKg: perKg(a.materialValue, a.mainKg),
    packagingPerKg: perKg(a.packagingValue, a.mainKg),
    glPerKg: perKg(a.mainValue, a.mainKg),
  };
}

const outputNameOf = (f: RunCostFigures): string =>
  (f.hasMainOutput ? (f.mainOutputNames.join(' + ') || '-') : WITHOUT_MAIN_OUTPUT);
const warehouseNameOf = (f: RunCostFigures): string => f.warehouses.map((w) => w.name).join(', ') || '-';

/** The report: per output x warehouse, the total (every run, also those without a main output), and each run. */
export function productionCostSummaryResponse(
  figures: RunCostFigures[],
  period: { start?: string; end?: string },
  warehouseId: string | null,
) {
  const runs = warehouseId ? figures.filter((f) => f.warehouses.some((w) => w.id === warehouseId)) : figures;
  const groups = new Map<string, { outputName: string; warehouseName: string; withoutMainOutput: boolean; agg: Agg }>();
  for (const f of runs) {
    const outputName = outputNameOf(f);
    const warehouseName = warehouseNameOf(f);
    const key = `${f.hasMainOutput ? 'M' : 'N'}|${outputName}|${warehouseName}`;
    const g = groups.get(key) ?? { outputName, warehouseName, withoutMainOutput: !f.hasMainOutput, agg: EMPTY };
    groups.set(key, { ...g, agg: plus(g.agg, f) });
  }
  const summary = [...groups.values()]
    .sort((a, b) => Number(a.withoutMainOutput) - Number(b.withoutMainOutput)
      || a.warehouseName.localeCompare(b.warehouseName) || a.outputName.localeCompare(b.outputName))
    .map((g) => ({ outputName: g.outputName, warehouseName: g.warehouseName, withoutMainOutput: g.withoutMainOutput, runCount: g.agg.runCount, ...metrics(g.agg) }));
  const total = runs.reduce(plus, EMPTY);
  return {
    period,
    summary,
    total: { outputName: 'TOTAL', warehouseName: '', withoutMainOutput: false, runCount: total.runCount, ...metrics(total) },
    runs: runs.map((f) => ({
      runId: f.runId,
      runNumber: f.runNumber,
      date: f.date,
      outputName: outputNameOf(f),
      warehouseName: warehouseNameOf(f),
      withoutMainOutput: !f.hasMainOutput,
      byproductNames: f.byproductNames,
      ...metrics(plus(EMPTY, f)),
    })),
    meta: { basis: 'posted' as const, runsWithoutMainOutput: runs.filter((f) => !f.hasMainOutput).length },
  };
}

/**
 * glSummary of the run detail: the posted values out and in, kg through toKg, the conversion credit,
 * and per kg of main output. Null when the run has no active movement (cancelled, or nothing posted).
 */
export function runGlSummary(f: RunCostFigures) {
  if (f.movementCount === 0) return null;
  const inputValue = f.materialValue.plus(f.packagingValue);
  return {
    inputQty: kg(f.inputQty),
    inputKg: kg(f.inputKg),
    inputValue: money(inputValue),
    materialValue: money(f.materialValue),
    packagingValue: money(f.packagingValue),
    mainQty: kg(f.mainQty),
    mainKg: kg(f.mainKg),
    mainValue: money(f.mainValue),
    byproductQty: kg(f.byproductQty),
    byproductKg: kg(f.byproductKg),
    byproductValue: money(f.byproductValue),
    /** Σ values in − Σ values out: + = more came in than went out (conversion credited), − = a loss. */
    conversionDiff: money(f.mainValue.plus(f.byproductValue).minus(inputValue)),
    /** Net credit on the conversion accounts in the run's active journals. */
    conversionCredit: money(f.conversionCredit),
    rawMaterialPerKg: perKg(f.materialValue, f.mainKg),
    packagingPerKg: perKg(f.packagingValue, f.mainKg),
    glPerKg: perKg(f.mainValue, f.mainKg),
    yieldPct: pct(f.mainKg, f.inputKg),
  };
}
