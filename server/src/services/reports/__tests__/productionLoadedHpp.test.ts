import { describe, it, expect } from 'vitest';
import { loadedHppSummary, type LoadedHppRun } from '../productionLoadedHpp';

const out = (itemId: string, quantity: number, unit = 'Kg') => ({ itemId, quantity, item: { code: itemId.toUpperCase(), name: `Item ${itemId}`, unit } });

const run = (id: string, materialCost: number, items: LoadedHppRun['items'], over: Partial<LoadedHppRun> = {}): LoadedHppRun => {
  const qty = items.reduce((s, l) => s + Number(l.quantity), 0);
  return {
    id, computedHpp: qty > 0 ? materialCost / qty : 0, totalMaterialCost: materialCost,
    totalCostInputSide: 0, totalCostOutputSide: 0, totalByproductValue: 0, items, ...over,
  };
};

describe('loadedHppSummary (E6-R13)', () => {
  it('divides by every product before the top five: 7 SKU 10.000 kg at 100 jt -> 10.000/kg (top five 8.000 kg)', () => {
    const qty = [2_000, 1_800, 1_600, 1_400, 1_200, 1_000, 1_000];
    const runs = qty.map((q, i) => run(`r${i}`, q * 10_000, [out(`sku${i}`, q)]));
    const s = loadedHppSummary(runs);
    expect(s.perProduct.map((p) => p.totalQty)).toEqual([2_000, 1_800, 1_600, 1_400, 1_200]);
    expect(s).toMatchObject({
      totalMaterialCost: 100_000_000, totalLoadedHpp: 100_000_000, avgLoadedHppPerKg: 10_000,
      runsWithHppCount: 7, totalMainKg: 10_000, runsOnKgBasis: 7,
    });
  });

  it('nets the costs and by-product value; ton converts to kg', () => {
    const s = loadedHppSummary([
      run('r1', 60_000_000, [out('beras', 6.5, 'Ton')], { totalCostInputSide: 3_000_000, totalCostOutputSide: 500_000, totalByproductValue: 1_500_000 }),
    ]);
    expect(s).toMatchObject({
      totalCostInputSide: 3_000_000, totalCostOutputSide: 500_000, totalByproductValue: 1_500_000,
      totalLoadedHpp: 62_000_000, totalMainKg: 6_500, avgLoadedHppPerKg: 9_538.46,
    });
  });

  it('keeps a run with a main output in pcs in the Rp totals but out of the per-kg figure', () => {
    const s = loadedHppSummary([
      run('r1', 10_000_000, [out('beras', 1_000)]),
      run('r2', 5_000_000, [out('beras', 400), out('pack', 10, 'Pcs')]),
    ]);
    expect(s).toMatchObject({ totalLoadedHpp: 15_000_000, avgLoadedHppPerKg: 10_000, totalMainKg: 1_000, runsOnKgBasis: 1 });
    expect(s.perProduct.find((p) => p.itemId === 'beras')).toMatchObject({ runs: 2, totalQty: 1_400 });
  });

  it('weights computedHpp per product by quantity and keeps the latest run last', () => {
    const s = loadedHppSummary([
      run('old', 9_000_000, [out('beras', 1_000)]),
      run('new', 33_000_000, [out('beras', 3_000)]),
    ]);
    expect(s.perProduct).toEqual([{
      itemId: 'beras', itemCode: 'BERAS', itemName: 'Item beras', unit: 'Kg', runs: 2, totalQty: 4_000,
      avgComputedHpp: 10_500, latestComputedHpp: 11_000,
    }]);
  });

  it('reads 0 per kg without a run on the kg basis', () => {
    expect(loadedHppSummary([])).toMatchObject({ avgLoadedHppPerKg: 0, totalMainKg: 0, runsOnKgBasis: 0, runsWithHppCount: 0 });
  });
});
