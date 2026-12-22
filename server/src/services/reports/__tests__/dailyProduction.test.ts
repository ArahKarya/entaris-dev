import { describe, it, expect } from 'vitest';
import { buildDailyProduction, type DailyProductionLine, type DailyProductionRunRow } from '../dailyProduction';

const line = (lineType: string, name: string, quantity: number, unit = 'Kg', isByProduct = false): DailyProductionLine =>
  ({ lineType, isByProduct, quantity, item: { name, unit } });

const run = (runNumber: string, items: DailyProductionLine[], yieldPct: number | null = null): DailyProductionRunRow =>
  ({ runNumber, date: new Date('2422-05-10'), yieldPct, items });

describe('buildDailyProduction (E6-R13)', () => {
  it('weights the yield by kg: 10.000 kg at 60% and 100 kg at 40% -> 59,8%, not the mean 50%', () => {
    const out = buildDailyProduction([
      run('PR-1', [line('Input', 'Gabah', 10_000), line('Output', 'Beras', 6_000)], 60),
      run('PR-2', [line('Input', 'Gabah', 100), line('Output', 'Beras', 40)], 40),
    ]);
    expect(out.summary).toEqual({
      totalRuns: 2, totalInputKg: 10_100, totalOutputKg: 6_040, totalByProductKg: 0, avgYield: 59.8, runsWithYield: 2,
    });
  });

  it('lists ByProduct lines and legacy Output rows flagged isByProduct, outside the main output kg', () => {
    const out = buildDailyProduction([
      run('PR-1', [
        line('Input', 'Gabah', 10_000),
        line('Output', 'Beras', 6_000),
        line('ByProduct', 'Bekatul', 1_000, 'Kg', true),
        line('Output', 'Sekam', 2, 'Ton', true),
      ], 60),
    ]);
    expect(out.runs[0].outputs).toEqual([
      { itemName: 'Beras', quantity: 6_000, unit: 'Kg', isByProduct: false },
      { itemName: 'Bekatul', quantity: 1_000, unit: 'Kg', isByProduct: true },
      { itemName: 'Sekam', quantity: 2, unit: 'Ton', isByProduct: true },
    ]);
    expect(out.runs[0]).toMatchObject({ inputKg: 10_000, outputKg: 6_000, byProductKg: 3_000, yieldPct: 60 });
    expect(out.summary).toMatchObject({ totalOutputKg: 6_000, totalByProductKg: 3_000, avgYield: 60 });
  });

  it('leaves runs without a kg yield out of avgYield instead of counting them as 0%', () => {
    const out = buildDailyProduction([
      run('PR-1', [line('Input', 'Gabah', 1_000), line('Output', 'Beras', 650), line('Input', 'Karung', 20, 'Pcs')], 65),
      // No main output (menir from broken rice).
      run('PR-2', [line('Input', 'Broken', 500), line('ByProduct', 'Menir', 300, 'Kg', true)]),
      // A main output in pcs next to rice: off the kg basis.
      run('PR-3', [line('Input', 'Gabah', 1_000), line('Output', 'Beras', 600), line('Output', 'Pack', 10, 'Pcs')], 60),
      // Input in pcs only.
      run('PR-4', [line('Input', 'Karung', 10, 'Pcs'), line('Output', 'Pack', 10, 'Pcs')]),
    ]);
    expect(out.summary).toEqual({
      totalRuns: 4, totalInputKg: 2_500, totalOutputKg: 1_250, totalByProductKg: 300, avgYield: 65, runsWithYield: 1,
    });
    expect(out.runs[3]).toMatchObject({ inputKg: 0, outputKg: 0, yieldPct: null });
  });

  it('has no average yield on a day without a kg run', () => {
    expect(buildDailyProduction([]).summary).toEqual({
      totalRuns: 0, totalInputKg: 0, totalOutputKg: 0, totalByProductKg: 0, avgYield: null, runsWithYield: 0,
    });
  });
});
