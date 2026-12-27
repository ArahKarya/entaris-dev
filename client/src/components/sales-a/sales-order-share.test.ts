import { describe, expect, it } from 'vitest';
import { headerOfNotes, headerShare, type OrderBilling } from './sales-order-share';

const order: OrderBilling = {
  id: 'so-1', soNumber: 'PSN-1', customerRefNo: null, subtotal: 10_000_000, taxPct: 11, potongan: 1_000_000, biayaLain: 300_000,
  grandTotal: 10_400_000, billedAmount: 0, billedPotongan: 0, billedBiayaLain: 0,
};
const note = (qty: number, salesOrder: OrderBilling | null = order) => ({
  salesOrder, items: [{ quantity: String(qty), salesOrderItem: salesOrder ? { rate: '100000', discount: '0' } : null }],
});

describe('headerOfNotes', () => {
  it('takes the whole header of an order delivered at once', () => {
    expect(headerOfNotes([note(100)], false)).toEqual({
      potongan: 1_000_000, biayaLain: 300_000, orders: [{ id: 'so-1', soNumber: 'PSN-1', grandTotal: 10_400_000, expected: 10_400_000 }],
    });
  });

  it('takes the part of a partial delivery, and two notes of one order as one', () => {
    expect(headerOfNotes([note(60)], false)).toMatchObject({ potongan: 600_000, biayaLain: 180_000, orders: [{ expected: 6_240_000 }] });
    expect(headerOfNotes([note(60), note(40)], false)).toMatchObject({ potongan: 1_000_000, orders: [{ expected: 10_400_000 }] });
  });

  it('counts what earlier invoices took', () => {
    const rest = { ...order, billedAmount: 6_000_000, billedPotongan: 600_000, billedBiayaLain: 180_000 };
    expect(headerOfNotes([note(40, rest)], false)).toMatchObject({ potongan: 400_000, biayaLain: 120_000 });
  });

  it('expects no PPN from a WAPU customer', () => {
    expect(headerOfNotes([note(100)], true).orders[0]!.expected).toBe(9_300_000);
  });

  it('takes the PPh of each line off what the invoice should come to', () => {
    const lines = [{ quantity: '60', salesOrderItem: { rate: '100000', discount: '0', pphPct: '2' } }, { quantity: '40', salesOrderItem: { rate: '100000', discount: '0', pphPct: '0' } }];
    expect(headerOfNotes([{ salesOrder: order, items: lines }], false).orders[0]!.expected).toBe(10_280_000);
    expect(headerOfNotes([{ salesOrder: order, items: lines }], true).orders[0]!.expected).toBe(9_180_000);
  });

  it('has nothing to add for a note without a Sales Order', () => {
    expect(headerOfNotes([note(5, null)], false)).toEqual({ potongan: 0, biayaLain: 0, orders: [] });
  });
});

describe('headerShare', () => {
  it('adds up to the total however the parts are rounded, and never passes it', () => {
    expect([0, 1, 2].map((i) => headerShare(100_000, 3, i, 1, 0))).toEqual([33_333, 33_334, 33_333]);
    expect(headerShare(100_000, 100, 0, 150, 0)).toBe(100_000);
    expect(headerShare(100_000, 100, 50, 50, 80_000)).toBe(20_000);
    expect(headerShare(-90_000, 90, 0, 30, 0)).toBe(-30_000);
  });
});
