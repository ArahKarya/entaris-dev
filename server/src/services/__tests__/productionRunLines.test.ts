import { describe, expect, it } from 'vitest';
import {
  buildProductionRunLineItems,
  dropBackfilledOutputPrices,
  manualValuationUnchanged,
  runValueUnchanged,
  type OldOutputLine,
  type RunValueSnapshot,
  type RunValueSubmission,
} from '../productionRunLines';

describe('buildProductionRunLineItems', () => {
  const base = {
    runId: 'run-1',
    warehouseId: 'wh-prod',
    inputs: [{ itemId: 'gkp', quantity: 1000 }],
    outputs: [
      { itemId: 'beras', quantity: 600 },
      { itemId: 'dedak', quantity: 100, isByProduct: true },
    ],
    batchSnapshots: [{ sourceMovementId: 'sm-batch' }],
    inputCosting: [{ unitCost: 5800.5 }],
    outputCosting: [
      { persistedUnitPrice: 9500, priceIsManual: true, yieldPct: 60 },
      { persistedUnitPrice: 1500, priceIsManual: false, yieldPct: null },
    ],
  };

  it('stamps the production warehouse on every input and output line', () => {
    const lines = buildProductionRunLineItems(base);
    expect(lines).toHaveLength(3);
    expect(lines.every((l) => l.warehouseId === 'wh-prod')).toBe(true);
    expect(lines.every((l) => l.productionRunId === 'run-1')).toBe(true);
  });

  it('keeps batch, yield and resolved price semantics; an input is priced at its ledger cost, batch line included', () => {
    const [input, main, byProduct] = buildProductionRunLineItems(base);
    // A picked batch stores the ledger cost it was taken out at, not the batch's own cost (E6-R3).
    expect(input).toMatchObject({ lineType: 'Input', sourceMovementId: 'sm-batch', batchUnitCost: 5800.5, unitPrice: 5800.5 });
    expect(main).toMatchObject({ lineType: 'Output', unitPrice: 9500, yieldPct: 60, isByProduct: false });
    expect(byProduct).toMatchObject({ lineType: 'ByProduct', unitPrice: 1500, yieldPct: null, isByProduct: true });
  });

  it('stores no batch cost for unpicked inputs', () => {
    const [input] = buildProductionRunLineItems({ ...base, batchSnapshots: [] });
    expect(input).toMatchObject({ sourceMovementId: null, batchUnitCost: null });
  });
});

describe('buildProductionRunLineItems price_is_manual', () => {
  it('flags typed main output prices only, never by-products', () => {
    const lines = buildProductionRunLineItems({
      runId: 'r', warehouseId: 'w', inputs: [], batchSnapshots: [], inputCosting: [],
      outputs: [{ itemId: 'a', quantity: 1 }, { itemId: 'b', quantity: 1 }, { itemId: 'c', quantity: 1, isByProduct: true }],
      outputCosting: [
        { persistedUnitPrice: 5, priceIsManual: true, yieldPct: 10 },
        { persistedUnitPrice: 7, priceIsManual: false, yieldPct: 10 },
        { persistedUnitPrice: 20, priceIsManual: true, yieldPct: null },
      ],
    });
    expect(lines.map((l) => (l as { priceIsManual: boolean }).priceIsManual)).toEqual([true, false, false]);
  });
});

describe('dropBackfilledOutputPrices', () => {
  const old = (itemId: string, unitPrice: number | null, priceIsManual = false): OldOutputLine =>
    ({ itemId, lineType: 'Output', isByProduct: false, unitPrice, priceIsManual });

  it('drops a price equal to the old HPP on a non-manual line (within 0.005)', () => {
    const out = dropBackfilledOutputPrices([{ itemId: 'a', unitPrice: 10166.67 }], [old('a', 10166.67)], 10166.6667);
    expect(out[0]!.unitPrice).toBeNull();
  });

  it('drops a price sitting exactly a half cent from the old HPP (no float drift)', () => {
    expect(dropBackfilledOutputPrices([{ itemId: 'a', unitPrice: 11000.01 }], [old('a', 11000.01)], 11000.005)[0]!.unitPrice).toBeNull();
    expect(dropBackfilledOutputPrices([{ itemId: 'a', unitPrice: 6000.13 }], [old('a', 6000.13)], 6000.125)[0]!.unitPrice).toBeNull();
  });

  it('keeps a typed line, a different price and a by-product', () => {
    const out = dropBackfilledOutputPrices(
      [{ itemId: 'a', unitPrice: 10166.67 }, { itemId: 'b', unitPrice: 9000 }, { itemId: 'c', unitPrice: 10166.67, isByProduct: true }],
      [old('a', 10166.67, true), old('b', 10166.67)],
      10166.6667,
    );
    expect(out.map((o) => o.unitPrice)).toEqual([10166.67, 9000, 10166.67]);
  });

  it('matches several main outputs of one item by order', () => {
    const out = dropBackfilledOutputPrices(
      [{ itemId: 'a', unitPrice: 100 }, { itemId: 'a', unitPrice: 100 }],
      [old('a', 100, false), old('a', 100, true)],
      100,
    );
    expect(out.map((o) => o.unitPrice)).toEqual([null, 100]);
  });

  it('does nothing without an old HPP or a matching old line', () => {
    expect(dropBackfilledOutputPrices([{ itemId: 'a', unitPrice: 5 }], [old('a', 5)], null)[0]!.unitPrice).toBe(5);
    expect(dropBackfilledOutputPrices([{ itemId: 'z', unitPrice: 5 }], [old('a', 5)], 5)[0]!.unitPrice).toBe(5);
  });
});

describe('runValueUnchanged', () => {
  const date = new Date('2123-03-01T00:00:00.000Z');
  const line = { unitPrice: null, isByProduct: false, priceIsManual: false, sourceMovementId: null, warehouseId: 'wh' };
  const stored: RunValueSnapshot = {
    date,
    lines: [
      // Stored order differs from the form's; Decimal strings as Prisma returns them.
      { ...line, itemId: 'dedak', lineType: 'ByProduct', quantity: '50.000', unitPrice: '1500.000000', isByProduct: true },
      { ...line, itemId: 'beras', lineType: 'Output', quantity: '1000.000', unitPrice: '12000.000000' },
      { ...line, itemId: 'gabah', lineType: 'Input', quantity: '2000.000', unitPrice: '6000.000000', sourceMovementId: 'b1' },
    ],
    costs: [{ standardId: null, description: 'Listrik', costSide: 'InputSide', basis: 'Fixed', rate: '100000.0000', costAccountId: 'acc' }],
    hppManualOverride: false,
    computedHpp: '12000.000000',
  };
  const next: RunValueSubmission = {
    date,
    warehouseId: 'wh',
    inputs: [{ itemId: 'gabah', quantity: 2000, sourceMovementId: 'b1' }],
    // Main output back-filled (dropped to null by dropBackfilledOutputPrices): not typed.
    outputs: [{ itemId: 'beras', quantity: 1000, unitPrice: null }, { itemId: 'dedak', quantity: 50, unitPrice: 1500, isByProduct: true }],
    costs: [{ description: 'Listrik', costSide: 'InputSide', basis: 'Fixed', rate: 100000, costAccountId: 'acc' }],
    hppOverride: null,
  };

  it('is true when only header fields can differ', () => {
    expect(runValueUnchanged(stored, next)).toBe(true);
  });

  it.each<[string, Partial<RunValueSubmission>]>([
    ['the date', { date: new Date('2123-03-02T00:00:00.000Z') }],
    ['the warehouse', { warehouseId: 'wh2' }],
    ['an input quantity', { inputs: [{ itemId: 'gabah', quantity: 2000.5, sourceMovementId: 'b1' }] }],
    ['an input batch', { inputs: [{ itemId: 'gabah', quantity: 2000, sourceMovementId: null }] }],
    ['a typed main price', { outputs: [{ itemId: 'beras', quantity: 1000, unitPrice: 12000 }, { itemId: 'dedak', quantity: 50, unitPrice: 1500, isByProduct: true }] }],
    ['a by-product value', { outputs: [{ itemId: 'beras', quantity: 1000 }, { itemId: 'dedak', quantity: 50, unitPrice: 1600, isByProduct: true }] }],
    ['an extra output', { outputs: [...next.outputs, { itemId: 'menir', quantity: 10, isByProduct: true }] }],
    ['a cost rate', { costs: [{ description: 'Listrik', costSide: 'InputSide', basis: 'Fixed', rate: 110000, costAccountId: 'acc' }] }],
    ['a dropped cost line', { costs: [] }],
    ['an HPP override', { hppOverride: 12000 }],
  ])('is false when %s changes', (_label, change) => {
    expect(runValueUnchanged(stored, { ...next, ...change })).toBe(false);
  });

  it('compares a typed main price and the override exactly', () => {
    const typed: RunValueSnapshot = {
      ...stored,
      lines: stored.lines.map((l) => (l.lineType === 'Output' ? { ...l, priceIsManual: true } : l)),
      hppManualOverride: true,
    };
    const withPrice = { ...next, outputs: [{ itemId: 'beras', quantity: 1000, unitPrice: 12000 }, next.outputs[1]!], hppOverride: 12000 };
    expect(runValueUnchanged(typed, withPrice)).toBe(true);
    expect(runValueUnchanged(typed, { ...withPrice, hppOverride: 12000.5 })).toBe(false);
  });
});

describe('manualValuationUnchanged (E6-R7)', () => {
  const main = (priceIsManual: boolean, unitPrice: string | null = '10000.000000', quantity = '600.000') =>
    ({ itemId: 'beras', lineType: 'Output', quantity, unitPrice, isByProduct: false, priceIsManual });
  const bp = { itemId: 'dedak', lineType: 'ByProduct', quantity: '50.000', unitPrice: '1500.000000', isByProduct: true, priceIsManual: false };
  const backfilled = { hppOverride: null, outputs: [{ itemId: 'beras', quantity: 600, unitPrice: null }, { itemId: 'dedak', quantity: 50, unitPrice: 1500, isByProduct: true }] };
  const typed = (price: number, hppOverride: number | null = null) =>
    ({ hppOverride, outputs: [{ itemId: 'beras', quantity: 600, unitPrice: price }, backfilled.outputs[1]!] });

  it('a run without a manual valuation is unchanged only without one', () => {
    const stored = { lines: [main(false), bp], hppManualOverride: false, computedHpp: '10000.000000' };
    expect(manualValuationUnchanged(stored, backfilled)).toBe(true);
    expect(manualValuationUnchanged(stored, typed(9000))).toBe(false);
    expect(manualValuationUnchanged(stored, { ...backfilled, hppOverride: 9000 })).toBe(false);
  });

  it('an override is unchanged at the stored HPP, changed when dropped or moved', () => {
    const stored = { lines: [main(false, '9000.000000'), bp], hppManualOverride: true, computedHpp: '9000.000000' };
    expect(manualValuationUnchanged(stored, { ...backfilled, hppOverride: 9000 })).toBe(true);
    expect(manualValuationUnchanged(stored, { ...backfilled, hppOverride: 8000 })).toBe(false);
    expect(manualValuationUnchanged(stored, backfilled)).toBe(false);
  });

  it('typed prices compare exactly; dropping the override is unchanged only when every main output is typed', () => {
    const allTyped = { lines: [main(true, '9500.000000'), bp], hppManualOverride: true, computedHpp: '10166.666667' };
    expect(manualValuationUnchanged(allTyped, typed(9500))).toBe(true);
    expect(manualValuationUnchanged(allTyped, typed(9400))).toBe(false);
    const mixed = {
      lines: [main(true, '9500.000000'), { ...main(false), itemId: 'menir' }, bp],
      hppManualOverride: true,
      computedHpp: '10166.666667',
    };
    const mixedNext = { hppOverride: null, outputs: [{ itemId: 'beras', quantity: 300, unitPrice: 9500 }, { itemId: 'menir', quantity: 300, unitPrice: null }] };
    expect(manualValuationUnchanged(mixed, mixedNext)).toBe(false);
    expect(manualValuationUnchanged(mixed, { ...mixedNext, hppOverride: 10166.666667 })).toBe(true);
  });

  it('with the stored cost totals, tells a typed price run from an override by redoing the computed HPP', async () => {
    // 6.100.000 over 600 kg of main output: 10.166,666667.
    const totals = { totalMaterialCost: '6000000.0000', totalCostInputSide: '300000.0000', totalCostOutputSide: '0.0000', totalByproductValue: '200000.0000' };
    const lines = [{ ...main(true, '9500.000000', '300.000'), itemId: 'beras' }, { ...main(false, '10166.666667', '300.000'), itemId: 'menir' }, bp];
    const next = { hppOverride: null, outputs: [{ itemId: 'beras', quantity: 300, unitPrice: 9500 }, { itemId: 'menir', quantity: 300, unitPrice: null }] };
    const typedOnly = { lines, hppManualOverride: true, computedHpp: '10166.666667', costTotals: totals };
    expect(manualValuationUnchanged(typedOnly, next)).toBe(true);
    const overridden = { ...typedOnly, computedHpp: '9000.000000' };
    expect(manualValuationUnchanged(overridden, next)).toBe(false);
    expect(manualValuationUnchanged(overridden, { ...next, hppOverride: 9000 })).toBe(true);
  });
});

