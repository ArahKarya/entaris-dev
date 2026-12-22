import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import type { RunCostFigures } from '../productionCostSummary';
import { productionCostSummaryResponse, runGlSummary, WITHOUT_MAIN_OUTPUT } from '../productionCostSummaryResponse';

const D = (v: number) => new Decimal(v);

function run(over: Partial<RunCostFigures> & { runId: string }): RunCostFigures {
  return {
    runNumber: over.runId.toUpperCase(),
    date: new Date('2421-03-05'),
    hasMainOutput: true,
    mainOutputNames: ['Beras'],
    byproductNames: [],
    warehouses: [{ id: 'wa', name: 'Gudang A' }],
    movementCount: 3,
    inputQty: D(0), inputKg: D(0), materialValue: D(0), packagingValue: D(0),
    mainQty: D(0), mainKg: D(0), mainNonMassQty: D(0), mainValue: D(0), byproductQty: D(0), byproductKg: D(0), byproductValue: D(0),
    conversionCredit: D(0),
    ...over,
  };
}

/** Gabah 10.000 kg (60 jt) + karung 400 pcs (1,2 jt) -> beras 6.500 kg, conversion 3 jt (PRD E6-R12). */
const beras = run({
  runId: 'r1', inputQty: D(10_400), inputKg: D(10_000), materialValue: D(60_000_000), packagingValue: D(1_200_000),
  mainQty: D(6_500), mainKg: D(6_500), mainValue: D(64_200_000), conversionCredit: D(3_000_000),
});
/** Menir from broken rice (3 jt), no main output, in warehouse B. */
const menir = run({
  runId: 'r2', hasMainOutput: false, mainOutputNames: [], byproductNames: ['Menir'], warehouses: [{ id: 'wb', name: 'Gudang B' }],
  inputQty: D(1_000), inputKg: D(1_000), materialValue: D(3_000_000), byproductQty: D(600), byproductKg: D(600), byproductValue: D(2_400_000),
});

describe('productionCostSummaryResponse', () => {
  it('splits material and packaging per kg of main output and keeps the yield on the kg basis', () => {
    const body = productionCostSummaryResponse([beras], { start: '2421-03-01', end: '2421-03-31' }, null);
    expect(body.summary).toEqual([expect.objectContaining({
      outputName: 'Beras', warehouseName: 'Gudang A', withoutMainOutput: false, runCount: 1,
      inputKg: 10_000, inputRp: 61_200_000, materialRp: 60_000_000, packagingRp: 1_200_000,
      rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, inputPerKg: 6_000, yieldPct: 65, glPerKg: 9_876.92,
      conversionCostRp: 3_000_000,
    })]);
  });

  it('puts a run without a main output on a row of its own and in the total sums, not in the total ratios', () => {
    const body = productionCostSummaryResponse([menir, beras], {}, null);
    expect(body.summary.map((g) => [g.outputName, g.withoutMainOutput])).toEqual([['Beras', false], [WITHOUT_MAIN_OUTPUT, true]]);
    expect(body.summary[1]).toMatchObject({ materialRp: 3_000_000, mainKg: 0, rawMaterialPerKg: null, yieldPct: null, glPerKg: null });
    // The 3 jt of broken rice went into menir and COGS, not into rice: the ratios stay the rice run's.
    expect(body.total).toMatchObject({
      runCount: 2, materialRp: 63_000_000, inputKg: 11_000, mainKg: 6_500, inputPerKg: 5_727.27,
      yieldPct: 65, rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, glPerKg: 9_876.92,
    });
    expect(body.runs.find((r) => r.runId === 'r2')).toMatchObject({ outputName: WITHOUT_MAIN_OUTPUT, byproductNames: ['Menir'] });
    expect(body.meta).toEqual({ basis: 'posted', runsWithoutMainOutput: 1, runsWithNonMassMainOutput: 0 });
  });

  it('keeps a main output in pcs out of every ratio: its run, its group and the total', () => {
    // Gabah 1.000 kg (6 jt) -> 130 pcs of 5 kg packs; and a mixed run: 600 kg rice + 10 pcs.
    const packs = run({
      runId: 'r3', mainOutputNames: ['Beras Pack 5kg'], inputQty: D(1_000), inputKg: D(1_000), materialValue: D(6_000_000),
      mainQty: D(130), mainNonMassQty: D(130), mainValue: D(6_000_000),
    });
    const mixed = run({
      runId: 'r4', mainOutputNames: ['Beras', 'Beras Pack 5kg'], inputQty: D(1_000), inputKg: D(1_000), materialValue: D(6_000_000),
      mainQty: D(610), mainKg: D(600), mainNonMassQty: D(10), mainValue: D(6_000_000),
    });
    const body = productionCostSummaryResponse([beras, packs, mixed], {}, null);
    for (const id of ['r3', 'r4']) {
      expect(body.runs.find((r) => r.runId === id)).toMatchObject({
        nonMassMainOutput: true, yieldPct: null, rawMaterialPerKg: null, packagingPerKg: null, glPerKg: null,
      });
    }
    expect(body.summary.find((g) => g.outputName === 'Beras Pack 5kg')).toMatchObject({ glPerKg: null, yieldPct: null });
    expect(body.total).toMatchObject({
      runCount: 3, materialRp: 72_000_000, inputKg: 12_000, mainKg: 7_100,
      yieldPct: 65, rawMaterialPerKg: 9_230.77, glPerKg: 9_876.92,
    });
    expect(body.meta.runsWithNonMassMainOutput).toBe(2);
    expect(runGlSummary(mixed)).toMatchObject({ nonMassMainOutput: true, mainKg: 600, glPerKg: null, yieldPct: null });
  });

  it('filters runs by any of their warehouses', () => {
    const body = productionCostSummaryResponse([menir, beras], {}, 'wb');
    expect(body.runs.map((r) => r.runId)).toEqual(['r2']);
    expect(body.total.runCount).toBe(1);
  });
});

describe('runGlSummary', () => {
  it('reports values, kg and the conversion credit; null without an active movement', () => {
    expect(runGlSummary(beras)).toMatchObject({
      inputQty: 10_400, inputKg: 10_000, inputValue: 61_200_000, mainKg: 6_500, conversionCredit: 3_000_000,
      conversionDiff: 3_000_000, rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, yieldPct: 65, nonMassMainOutput: false,
    });
    expect(runGlSummary(menir)).toMatchObject({ conversionDiff: -600_000, rawMaterialPerKg: null, yieldPct: null });
    expect(runGlSummary({ ...beras, movementCount: 0 })).toBeNull();
  });
});
