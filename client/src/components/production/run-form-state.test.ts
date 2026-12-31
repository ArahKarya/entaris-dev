import { describe, expect, it } from 'vitest';
import { runFormFromPayload, runFormFromRun } from './run-form-state';

describe('what the production run form starts with', () => {
  it('a run to edit: lines by side, typed prices only, its Customer', () => {
    const form = runFormFromRun({
      date: '2690-03-05T00:00:00.000Z', consignmentOwnerId: 'cust-x', computedHpp: '615.38', hppOverridden: false,
      items: [
        { lineType: 'Input', itemId: 'paddy-x', quantity: '1000.000', warehouseId: 'w1' },
        { lineType: 'Output', itemId: 'rice-x', quantity: '650', unitPrice: '615.38', priceIsManual: false },
        { lineType: 'ByProduct', itemId: 'bran-x', quantity: '80', unitPrice: '0' },
      ],
      runProcesses: [{ process: { id: 'p1' } }], plannedStart: '2690-03-05T01:00:00.000Z',
    });
    expect(form).toMatchObject({
      date: '2690-03-05', warehouseId: 'w1', consignmentOwnerId: 'cust-x', hppOverride: '', processIds: ['p1'], oeeOpen: true, allowNegativeStock: false,
      inputs: [{ itemId: 'paddy-x', quantity: '1000', sourceMovementId: '' }],
      outputs: [{ itemId: 'rice-x', quantity: '650', unitPrice: '', isByProduct: false }, { itemId: 'bran-x', quantity: '80', unitPrice: '', isByProduct: true }],
    });
    expect(form.plannedEnd).toBe('2690-03-05T17:00');
  });

  it('a stored override and a typed price come back; a new run has one empty line of each side', () => {
    const edited = runFormFromRun({ date: '2690-03-05', computedHpp: '500', hppOverridden: true, items: [{ lineType: 'Output', itemId: 'r', quantity: 1, unitPrice: '700', priceIsManual: true }] });
    expect([edited.hppOverride, edited.outputs[0].unitPrice]).toEqual(['500', '700']);
    const blank = runFormFromRun(null);
    expect(blank).toMatchObject({ consignmentOwnerId: '', warehouseId: '', oeeOpen: false, costs: [] });
    expect([blank.inputs.length, blank.outputs.length]).toEqual([1, 1]);
    expect(blank.plannedStart).toMatch(/T08:00$/);
  });

  it('a payload keeps its Customer, its cost lines and its bypass; it has no default shift', () => {
    expect(runFormFromPayload({
      date: '2690-03-05', consignmentOwnerId: 'cust-x', inputs: [], outputs: [{ itemId: 'r', quantity: 5, unitPrice: null, isByProduct: true }],
      costs: [{ costSide: 'InputSide', basis: 'InputQty', rate: 360, description: 'Konversi' }], allowNegativeStock: true, negativeStockReason: 'stok menyusul',
    })).toMatchObject({
      consignmentOwnerId: 'cust-x', plannedStart: '', allowNegativeStock: true, negativeStockReason: 'stok menyusul',
      outputs: [{ itemId: 'r', quantity: '5', unitPrice: '', isByProduct: true }],
      costs: [{ standardId: '', rate: '360', description: 'Konversi', costAccountId: '' }],
    });
  });
});
