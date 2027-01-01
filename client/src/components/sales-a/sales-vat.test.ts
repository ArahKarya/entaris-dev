import { describe, expect, it } from 'vitest';
import type { PendingDO } from './InvoiceDOPicker';
import { notesWithVat, pickedVatPct, salesVatOn, showsVat, taxInvoiceMonths, vatHint, wapuLineRates } from './sales-vat';

const PKP = { taxStatus: 'PKP', pkpSince: '2026-07-01', defaultVatPct: '11' } as const;
const NON_PKP = { taxStatus: 'NON_PKP' } as const;
const vat = salesVatOn(PKP, '2026-08-01', false);
const items = [{ id: 'taxable', vatStatus: 'TAXABLE' }, { id: 'exempt', vatStatus: 'EXEMPT' }, { id: 'unset', vatStatus: null }];

describe('pickedVatPct', () => {
  it('follows the item at a PKP company and keeps what is typed without a status', () => {
    expect(['TAXABLE', 'EXEMPT', 'NOT_TAXABLE', null].map((s) => pickedVatPct(s, vat, 5))).toEqual([11, 0, 0, 5]);
  });
  it('is 0 for WAPU and Non PKP, and untouched while the company has no status', () => {
    expect(pickedVatPct('TAXABLE', { ...vat, isWapu: true }, 5)).toBe(0);
    expect(pickedVatPct('TAXABLE', salesVatOn(NON_PKP, '2026-08-01', false), 5)).toBe(0);
    expect(pickedVatPct('TAXABLE', salesVatOn(null, '2026-08-01', false), 5)).toBe(5);
  });
});

describe('showsVat', () => {
  it('hides the column at Non PKP, unless a line still has a rate', () => {
    const nonPkp = salesVatOn(NON_PKP, '2026-08-01', false);
    expect(showsVat(nonPkp, [{ taxPct: 0 }])).toBe(false);
    expect(showsVat(nonPkp, [{ taxPct: 11 }])).toBe(true);
    expect(showsVat(salesVatOn(null, '2026-08-01', false), [])).toBe(true);
  });
});

describe('vatHint', () => {
  const hint = (inventoryItemId: string, taxPct: number, over = {}) => vatHint({ inventoryItemId, taxPct }, items, undefined, { ...vat, ...over });
  it('names an item without a status and a taxable one at 0%, except for WAPU', () => {
    expect(hint('unset', 11)).toBe('statusMissing');
    expect(hint('taxable', 0)).toBe('taxableZero');
    expect(hint('taxable', 0, { isWapu: true })).toBeNull();
    expect([hint('taxable', 11), hint('exempt', 0), hint('other', 0), hint('unset', 0, { regime: 'UNSET' })]).toEqual([null, null, null, null]);
  });
});

describe('notesWithVat', () => {
  const line = (over: object) => ({ id: 'l', inventoryItemId: 'taxable', quantity: 1, unit: 'kg', itemName: 'x', ...over });
  const pct = (note: object, settings: Parameters<typeof notesWithVat>[1] = PKP, isWapu = false) =>
    notesWithVat([{ id: 'n', doNumber: 'DO', date: '2026-08-01', ...note } as unknown as PendingDO], settings, items, isWapu)[0]!.items.map((l) => l.billTaxPct);

  it('takes the rate of the order line, else of the order, else of the note, else of the item', () => {
    expect(pct({ salesOrder: { taxPct: 0 }, items: [line({ salesOrderItem: { taxPct: '11' } }), line({ salesOrderItem: { taxPct: '0' } })] })).toEqual([11, 0]);
    expect(pct({ salesOrder: { taxPct: 5 }, items: [line({ salesOrderItem: { taxPct: null } })] })).toEqual([5]);
    expect(pct({ salesOrder: { taxPct: 0 }, items: [line({ salesOrderItem: { taxPct: null } })] })).toEqual([11]);
    expect(pct({ items: [line({ priceTaxPct: '7' }), line({}), line({ inventoryItemId: 'exempt' })] })).toEqual([7, 11, 0]);
  });
  it('follows the item where the 0 of the order dates from before PKP, and keeps a 0 agreed later', () => {
    const ordered = (inventoryItemId: string, date: string) => line({ inventoryItemId, salesOrderItem: { taxPct: '0', salesOrder: { date } } });
    expect(pct({ salesOrder: { taxPct: 0 }, items: [ordered('taxable', '2026-06-30T00:00:00.000Z'), ordered('exempt', '2026-06-30'), ordered('taxable', '2026-07-01')] })).toEqual([11, 0, 0]);
  });
  it('charges nothing on goods delivered before PKP', () => {
    expect(pct({ date: '2026-06-30', items: [line({ priceTaxPct: '11' })] })).toEqual([0]);
    expect(pct({ date: '2026-06-30', items: [line({ priceTaxPct: '11' })] }, null)).toEqual([11]);
  });
  it('bills a WAPU Customer at the rate its order or note states, else at 0', () => {
    const wapu = (note: object) => pct(note, PKP, true);
    expect(wapu({ items: [line({ priceTaxPct: '11' }), line({}), line({ priceTaxPct: null })] })).toEqual([11, 0, 0]);
    expect(wapu({ salesOrder: { taxPct: 0 }, items: [line({ salesOrderItem: { taxPct: '11' } }), line({ salesOrderItem: { taxPct: '0' } })] })).toEqual([11, 0]);
    expect(wapu({ salesOrder: { taxPct: 11 }, items: [line({ salesOrderItem: { taxPct: null } })] })).toEqual([11]);
    expect(wapu({ salesOrder: { taxPct: 0 }, items: [line({ salesOrderItem: { taxPct: null } })] })).toEqual([0]);
    expect(wapu({ items: [line({ salesOrderItem: { taxPct: '0', salesOrder: { date: '2026-06-30' } } })] })).toEqual([0]);
  });
});

describe('wapuLineRates', () => {
  it('keeps the rate a billed note line states and zeroes the other lines', () => {
    const notes = [{ id: 'n', items: [{ id: 'a', billTaxPct: 11 }, { id: 'b', billTaxPct: 0 }] }] as unknown as PendingDO[];
    const rows = [{ deliveryOrderItemId: 'a', taxPct: 11 }, { deliveryOrderItemId: 'b', taxPct: 11 }, { deliveryOrderItemId: null, taxPct: 11 }, { deliveryOrderItemId: 'gone', taxPct: 5 }];
    expect(wapuLineRates(rows, notes).map((r) => r.taxPct)).toEqual([11, 0, 0, 0]);
  });
});

describe('taxInvoiceMonths', () => {
  it('names the months of PKP notes when there is more than one', () => {
    const notes = ['2026-08-31', '2026-07-02', '2026-08-01', '2026-06-30'].map((date) => ({ date }));
    expect(taxInvoiceMonths(notes, PKP)).toEqual(['2026-07', '2026-08']);
    expect(taxInvoiceMonths(notes.slice(0, 1), PKP)).toEqual([]);
    expect(taxInvoiceMonths(notes, NON_PKP)).toEqual([]);
  });
});
