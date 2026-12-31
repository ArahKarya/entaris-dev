import { describe, expect, it } from 'vitest';
import {
  assertCostBasesHaveMass,
  computeProductionCosting,
  PRODUCTION_BASIS_NO_MASS,
  PRODUCTION_HPP_ABOVE_COST,
  PRODUCTION_NRV_ABOVE_COST,
  PRODUCTION_PRICE_ABOVE_COST,
  type ProductionCostingInput,
} from '../productionCosting';

// PRD R1: GKP 1.000 kg @6.000, conversion 300/kg on input qty, bekatul 100 kg at NRV 2.000, beras 600 kg.
function r1(overrides: Partial<ProductionCostingInput> = {}): ProductionCostingInput {
  return {
    inputs: [{ unit: 'Kg', quantity: 1000, value: 6_000_000 }],
    outputs: [
      { unit: 'Kg', quantity: 600, unitPrice: null },
      { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true },
    ],
    costs: [{ description: 'Giling', costSide: 'InputSide', basis: 'InputQty', rate: 300 }],
    hppOverride: null,
    ...overrides,
  };
}

describe('computeProductionCosting', () => {
  it('counts a value as lowered only below what rounding to cents leaves', () => {
    const lowered = (hppOverride: number | null) => computeProductionCosting(r1({ hppOverride })).loweredValue.toNumber();
    // Cost 6.100.000 over 600 kg = 10.166,666667: a price in cents may lie 600 x 0,005 = Rp 3 below it.
    expect([lowered(null), lowered(10_166.67), lowered(10_166.666667), lowered(10_166.665)]).toEqual([0, 0, 0, 0]);
    expect([lowered(10_166.65), lowered(10_000)]).toEqual([10, 100_000]);
  });

  it('computes the PRD R1 numbers, back-fills the main price and plans the journal', () => {
    const c = computeProductionCosting(r1());
    expect(c.totalMaterialCost.toNumber()).toBe(6_000_000);
    expect(c.totalCostInputSide.toNumber()).toBe(300_000);
    expect(c.totalCostOutputSide.toNumber()).toBe(0);
    expect(c.totalByproductValue.toNumber()).toBe(200_000);
    expect(c.computedHpp?.toNumber()).toBe(10166.666667);
    expect(c.hppOverridden).toBe(false);
    expect(c.manualValuation).toBe(false);
    expect(c.yieldPct).toBeCloseTo(60, 6);
    expect(c.totalInputQty).toBe(1000);
    expect(c.totalMainOutputQty).toBe(600);
    expect(c.byProductQty).toBe(100);

    expect(c.inputLines).toEqual([{ unitCost: 6000, totalValue: 6_000_000 }]);
    expect(c.outputLines[0]).toEqual({
      // HPP at UNIT_COST_DP: 600 x 10.166,666667 = 6.100.000,0002 -> 6.100.000 (no 0,02 rest as at 4 dp).
      unitCost: 10166.666667, totalValue: 6_100_000, unitCostLoaded: 10166.666667, persistedUnitPrice: 10166.666667, priceIsManual: false, yieldPct: 60,
    });
    expect(c.outputLines[1]).toEqual({
      unitCost: 2000, totalValue: 200_000, unitCostLoaded: 2000, persistedUnitPrice: 2000, priceIsManual: false, yieldPct: null,
    });

    expect(c.resolvedCosts[0]!.qtyBasis.toNumber()).toBe(1000);
    expect(c.resolvedCosts[0]!.totalAmount.toNumber()).toBe(300_000);

    expect(c.journalPlan).toEqual({
      diff: 300_000,
      inputCredits: [{ index: 0, amount: 6_000_000 }],
      outputDebits: [{ index: 0, amount: 6_100_000 }, { index: 1, amount: 200_000 }],
      toConversion: 300_000,
      toVariance: 0,
      toCogs: 0,
      loss: 0,
    });
  });

  it('takes an override below the computed HPP; the shortfall is the variance, the conversion credited in full', () => {
    const c = computeProductionCosting(r1({ hppOverride: 9000 }));
    expect(c.computedHpp?.toNumber()).toBe(9000);
    expect(c.hppOverridden).toBe(true);
    expect(c.outputLines[0]).toMatchObject({ unitCost: 9000, totalValue: 5_400_000, unitCostLoaded: 9000, persistedUnitPrice: 9000, priceIsManual: false });
    expect(c.manualValuation).toBe(true);
    expect(c.journalPlan).toMatchObject({ diff: -400_000, toConversion: 300_000, toVariance: 700_000, toCogs: 0, loss: 0 });
  });

  it('refuses an override above the computed HPP; half a cent per unit above is rounding, not a refusal', () => {
    expect(() => computeProductionCosting(r1({ hppOverride: 10_170 }))).toThrow(expect.objectContaining({ code: PRODUCTION_HPP_ABOVE_COST }));
    // 10.166,67 typed for 10.166,666667: 600 x 10.166,67 = 6.100.002 -> the 2,00 above is a COGS rounding credit.
    const c = computeProductionCosting(r1({ hppOverride: 10_166.67 }));
    expect(c.journalPlan).toMatchObject({ toConversion: 300_000, toVariance: 0, toCogs: 2, loss: 0 });
  });

  it('an override at the computed HPP posts no variance', () => {
    const c = computeProductionCosting(r1({ hppOverride: 10_166.666667 }));
    expect(c.journalPlan).toMatchObject({ toConversion: 300_000, toVariance: 0, toCogs: 0, loss: 0 });
  });

  it('an override of 0 still counts as overridden', () => {
    const c = computeProductionCosting(r1({ hppOverride: 0 }));
    expect(c.hppOverridden).toBe(true);
    expect(c.computedHpp?.toNumber()).toBe(0);
    expect(c.outputLines[0]).toMatchObject({ unitCost: 0, totalValue: 0, unitCostLoaded: 0, persistedUnitPrice: null });
  });

  it('refuses a typed main price above the cost (PRODUCTION_PRICE_ABOVE_COST)', () => {
    expect(() => computeProductionCosting(r1({
      outputs: [{ unit: 'Kg', quantity: 600, unitPrice: 11_000 }, { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true }],
    }))).toThrow(expect.objectContaining({ code: PRODUCTION_PRICE_ABOVE_COST }));
  });

  it('a typed main price below the cost wins; unit_cost_loaded keeps the HPP; the shortfall is the variance', () => {
    const c = computeProductionCosting(r1({
      outputs: [{ unit: 'Kg', quantity: 600, unitPrice: 10_000 }, { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true }],
    }));
    expect(c.computedHpp?.toNumber()).toBe(10166.666667);
    expect(c.hppOverridden).toBe(false);
    expect(c.manualValuation).toBe(true);
    expect(c.outputLines[0]).toMatchObject({ unitCost: 10_000, totalValue: 6_000_000, unitCostLoaded: 10166.666667, persistedUnitPrice: 10_000, priceIsManual: true });
    expect(c.journalPlan).toMatchObject({ diff: 200_000, toConversion: 300_000, toVariance: 100_000, toCogs: 0, loss: 0 });
  });

  it('typed prices may split the cost unevenly between main outputs, within its total', () => {
    // Cost less NRV 6.100.000 over 600 kg: premium 300 kg at 12.000 and medium 300 kg at 8.000 = 6.000.000.
    const outputs = (premium: number) => [
      { unit: 'Kg', quantity: 300, unitPrice: premium },
      { unit: 'Kg', quantity: 300, unitPrice: 8_000 },
      { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true },
    ];
    const c = computeProductionCosting(r1({ outputs: outputs(12_000) }));
    expect(c.journalPlan).toMatchObject({ toConversion: 300_000, toVariance: 100_000, toCogs: 0, loss: 0 });
    expect(() => computeProductionCosting(r1({ outputs: outputs(12_400) }))).toThrow(expect.objectContaining({ code: PRODUCTION_PRICE_ABOVE_COST }));
  });

  it('a typed price on one main output and a back-filled other: only the typed one makes the variance', () => {
    const c = computeProductionCosting(r1({
      outputs: [
        { unit: 'Kg', quantity: 300, unitPrice: 9_000 },
        { unit: 'Kg', quantity: 300 },
        { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true },
      ],
    }));
    expect(c.outputLines[1]).toMatchObject({ unitCost: 10166.666667, priceIsManual: false });
    // 300 x (10.166,666667 − 9.000) = 350.000
    expect(c.journalPlan).toMatchObject({ toVariance: 350_000, toCogs: 0, loss: 0 });
  });

  it('a typed main price of 0 is back-filled like an empty one', () => {
    const c = computeProductionCosting(r1({
      outputs: [{ unit: 'Kg', quantity: 600, unitPrice: 0 }, { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true }],
    }));
    expect(c.outputLines[0]).toMatchObject({ unitCost: 10166.666667, persistedUnitPrice: 10166.666667 });
    expect(c.manualValuation).toBe(false);
  });

  it('refuses by-product NRV above the total cost (PRD: NRV bekatul 13 jt over a 12 jt run); NRV equal to it passes', () => {
    const run = (nrv: number) => computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 2000, value: 10_000_000 }],
      outputs: [{ unit: 'Kg', quantity: 1000 }, { unit: 'Kg', quantity: 1000, unitPrice: nrv, isByProduct: true }],
      costs: [{ description: 'Konversi', costSide: 'InputSide', basis: 'Fixed', rate: 2_000_000 }],
    });
    expect(() => run(13_000)).toThrow(expect.objectContaining({ code: PRODUCTION_NRV_ABOVE_COST }));
    const c = run(12_000);
    expect(c.computedHpp?.toNumber()).toBe(0);
    expect(c.journalPlan).toMatchObject({ toConversion: 2_000_000, toVariance: 0, toCogs: 0, loss: 0 });
  });

  it('OutputQty uses the main output qty and Fixed takes the rate as the total', () => {
    const c = computeProductionCosting(r1({
      costs: [
        { description: 'Giling', costSide: 'InputSide', basis: 'OutputQty', rate: 400 },
        { description: 'Kemas', costSide: 'OutputSide', basis: 'Fixed', rate: 500_000 },
      ],
    }));
    expect(c.resolvedCosts.map((r) => [r.qtyBasis.toNumber(), r.totalAmount.toNumber()])).toEqual([[600, 240_000], [1, 500_000]]);
    expect(c.totalCostInputSide.toNumber()).toBe(240_000);
    expect(c.totalCostOutputSide.toNumber()).toBe(500_000);
    // (6.000.000 + 240.000 + 500.000 − 200.000) / 600
    expect(c.computedHpp?.toNumber()).toBe(10900);
    expect(c.journalPlan).toMatchObject({ diff: 740_000, toConversion: 740_000, toCogs: 0 });
  });

  it('zero-cost inputs leave no credit line; the HPP carries the conversion only', () => {
    const c = computeProductionCosting(r1({ inputs: [{ unit: 'Kg', quantity: 1000, value: 0 }] }));
    expect(c.inputLines).toEqual([{ unitCost: 0, totalValue: 0 }]);
    expect(c.totalMaterialCost.toNumber()).toBe(0);
    // (0 + 300.000 − 200.000) / 600
    expect(c.computedHpp?.toNumber()).toBe(166.666667);
    expect(c.journalPlan.inputCredits).toEqual([]);
    expect(c.journalPlan).toMatchObject({ diff: 300_000, toConversion: 300_000, toCogs: 0 });
  });

  it('a run with only by-products has no HPP and no yield', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 100, value: 100_000 }],
      outputs: [{ unit: 'Kg', quantity: 50, unitPrice: 1500, isByProduct: true }],
    });
    expect(c.computedHpp).toBeNull();
    expect(c.yieldPct).toBeNull();
    expect(c.outputLines[0]).toEqual({ unitCost: 1500, totalValue: 75_000, unitCostLoaded: 1500, persistedUnitPrice: 1500, priceIsManual: false, yieldPct: null });
    expect(c.journalPlan).toMatchObject({ diff: -25_000, loss: 25_000, toConversion: 0, toVariance: 0, toCogs: 0 });
  });

  it('takes each input at the value the ledger took out, not quantity x an average', () => {
    // Two lines of one item, the second taking the rest of the book (30.000 kg worth 100.000,00):
    // 33.333,33 and 66.666,67, where 20.000 x 3,333333 would be 66.666,66.
    const c = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 10_000, value: '33333.33' }, { unit: 'Kg', quantity: 20_000, value: '66666.67' }],
      outputs: [{ unit: 'Kg', quantity: 20_000 }],
    });
    expect(c.inputLines).toEqual([{ unitCost: 3.333333, totalValue: 33_333.33 }, { unitCost: 3.333334, totalValue: 66_666.67 }]);
    expect(c.totalMaterialCost.toNumber()).toBe(100_000);
    expect(c.computedHpp?.toNumber()).toBe(5);
    expect(c.outputLines[0]).toMatchObject({ unitCost: 5, totalValue: 100_000 });
    expect(c.journalPlan).toEqual({
      diff: 0,
      inputCredits: [{ index: 0, amount: 33_333.33 }, { index: 1, amount: 66_666.67 }],
      outputDebits: [{ index: 0, amount: 100_000 }],
      toConversion: 0,
      toVariance: 0,
      toCogs: 0,
      loss: 0,
    });
  });

  it('a balanced run plans no difference lines', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 100, value: 100_000 }],
      outputs: [{ unit: 'Kg', quantity: 50 }],
    });
    expect(c.computedHpp?.toNumber()).toBe(2000);
    expect(c.journalPlan).toMatchObject({ diff: 0, toConversion: 0, toCogs: 0, loss: 0 });
  });
});

describe('computeProductionCosting kg basis (E6-R5)', () => {
  const conversion = (basis: 'InputQty' | 'OutputQty', rate = 300) => [{ description: 'Giling', costSide: 'InputSide' as const, basis, rate }];

  it('PRD acceptance: gabah 10.000 kg + karung 400 pcs at 300/kg InputQty, beras 6.500 kg -> 3.000.000, yield 65%', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 10_000, value: 60_000_000 }, { unit: 'Pcs', quantity: 400, value: 400_000 }],
      outputs: [{ unit: 'Kg', quantity: 6500 }],
      costs: conversion('InputQty'),
    });
    expect(c.basisInputKg.toNumber()).toBe(10_000);
    expect(c.basisMainOutputKg.toNumber()).toBe(6500);
    expect(c.resolvedCosts[0]!.qtyBasis.toNumber()).toBe(10_000);
    expect(c.resolvedCosts[0]!.totalAmount.toNumber()).toBe(3_000_000);
    expect(c.yieldPct).toBe(65);
    expect(c.outputLines[0]!.yieldPct).toBe(65);
    // OEE keeps the raw sums.
    expect(c.totalInputQty).toBe(10_400);
  });

  it('PRD acceptance: 2 Ton + 500 kg -> a 2.500 kg basis', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Ton', quantity: 2, value: 12_000_000 }, { unit: 'Kg', quantity: 500, value: 3_000_000 }],
      outputs: [{ unit: 'Kg', quantity: 1500 }],
      costs: conversion('InputQty'),
    });
    expect(c.basisInputKg.toNumber()).toBe(2500);
    expect(c.resolvedCosts[0]!.totalAmount.toNumber()).toBe(750_000);
    expect(c.yieldPct).toBe(60);
  });

  it('PRD acceptance: pcs-only input with an InputQty cost is refused', () => {
    expect(() => computeProductionCosting({
      inputs: [{ unit: 'Pcs', quantity: 400, value: 400_000 }],
      outputs: [{ unit: 'Kg', quantity: 100 }],
      costs: conversion('InputQty'),
    })).toThrow(expect.objectContaining({ code: PRODUCTION_BASIS_NO_MASS }));
  });

  it('an OutputQty cost needs a main output in kg; a by-product in kg does not count', () => {
    expect(() => computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 100, value: 100_000 }],
      outputs: [{ unit: 'Karung', quantity: 10 }, { unit: 'Kg', quantity: 20, unitPrice: 1000, isByProduct: true }],
      costs: conversion('OutputQty'),
    })).toThrow(expect.objectContaining({ code: PRODUCTION_BASIS_NO_MASS }));
  });

  it('a Fixed cost needs no mass line; the yield is null without kg on either side', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Pcs', quantity: 400, value: 400_000 }],
      outputs: [{ unit: 'Pcs', quantity: 380 }],
      costs: [{ description: 'Jahit', costSide: 'InputSide', basis: 'Fixed', rate: 50_000 }],
    });
    expect(c.resolvedCosts[0]!.totalAmount.toNumber()).toBe(50_000);
    expect(c.yieldPct).toBeNull();
    expect(c.outputLines[0]!.yieldPct).toBeNull();
  });

  it('OutputQty counts main outputs in kg only (a Kuintal line converted, a sack line left out); line yields per kg', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 1000, value: 6_000_000 }],
      outputs: [
        { unit: 'Kuintal', quantity: 5 },
        { unit: 'Kg', quantity: 100 },
        { unit: 'Sak', quantity: 4 },
        { unit: 'Kg', quantity: 100, unitPrice: 2000, isByProduct: true },
      ],
      costs: conversion('OutputQty', 100),
    });
    expect(c.basisMainOutputKg.toNumber()).toBe(600);
    expect(c.resolvedCosts[0]!.totalAmount.toNumber()).toBe(60_000);
    expect(c.yieldPct).toBe(60);
    expect(c.outputLines.map((l) => l.yieldPct)).toEqual([50, 10, null, null]);
  });

  it('a yield above the stored range (numeric(5,2)) is null: Air 1.000 Liter + Tepung 20 Kg -> Adonan 1.000 Kg', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Liter', quantity: 1000, value: 0 }, { unit: 'Kg', quantity: 20, value: 200_000 }],
      outputs: [{ unit: 'Kg', quantity: 1000 }],
      costs: [{ description: 'Tetap', costSide: 'InputSide', basis: 'Fixed', rate: 50_000 }],
    });
    expect(c.basisInputKg.toNumber()).toBe(20);
    expect(c.yieldPct).toBeNull(); // 5000% would overflow production_runs.yield_pct
    expect(c.outputLines[0]!.yieldPct).toBeNull();
  });

  it('keeps a yield at the top of the stored range: 999.99%', () => {
    const c = computeProductionCosting({
      inputs: [{ unit: 'Kg', quantity: 100, value: 100_000 }],
      outputs: [{ unit: 'Kg', quantity: 999.99 }],
    });
    expect(c.yieldPct).toBe(999.99);
    expect(c.outputLines[0]!.yieldPct).toBe(999.99);
  });
});

describe('assertCostBasesHaveMass', () => {
  const lines = (unit: string, quantity: number) => [{ unit, quantity }];

  it('refuses an InputQty cost without kg input and an OutputQty cost without a main output in kg', () => {
    const giling = [{ description: 'Giling', basis: 'InputQty' as const }];
    expect(() => assertCostBasesHaveMass({ inputs: lines('Pcs', 400), outputs: lines('Kg', 100), costs: giling }))
      .toThrow(expect.objectContaining({ code: PRODUCTION_BASIS_NO_MASS }));
    const kemas = [{ description: 'Kemas', basis: 'OutputQty' as const }];
    expect(() => assertCostBasesHaveMass({
      inputs: lines('Kg', 100),
      outputs: [{ unit: 'Karung', quantity: 20 }, { unit: 'Kg', quantity: 10, isByProduct: true }],
      costs: kemas,
    })).toThrow(expect.objectContaining({ code: PRODUCTION_BASIS_NO_MASS }));
  });

  it('passes a Fixed cost, and per-kg costs with kg on their side', () => {
    expect(() => assertCostBasesHaveMass({ inputs: lines('Pcs', 400), outputs: lines('Sak', 4), costs: [{ description: 'Tetap', basis: 'Fixed' }] })).not.toThrow();
    expect(() => assertCostBasesHaveMass({
      inputs: lines('Ton', 1), outputs: lines('Kg', 600),
      costs: [{ description: 'Giling', basis: 'InputQty' }, { description: 'Kemas', basis: 'OutputQty' }],
    })).not.toThrow();
  });
});
