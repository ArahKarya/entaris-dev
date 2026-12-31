import { describe, it, expect } from 'vitest';
import type { PendingDO } from './InvoiceDOPicker';
import { notesDatedAfter, rowsOfNote, rowsWithoutPrice } from './invoice-delivery-billing';

describe('notesDatedAfter', () => {
  const notes = [
    { doNumber: 'DO-1', date: '2026-12-01T00:00:00.000Z' },
    { doNumber: 'DO-2', date: '2026-12-10T00:00:00.000Z' },
    { doNumber: 'DO-3', date: '2026-12-11' },
  ];

  it('lists only notes dated after the invoice day; the same day is allowed', () => {
    expect(notesDatedAfter(notes, '2026-12-10')).toEqual(['DO-3']);
  });

  it('is empty when every note is on or before the invoice day, or without an invoice day', () => {
    expect(notesDatedAfter(notes, '2026-12-31')).toEqual([]);
    expect(notesDatedAfter(notes, '')).toEqual([]);
  });
});

describe('rowsWithoutPrice', () => {
  const rows = (line: object) => rowsOfNote({
    id: 'n', doNumber: 'DO-1', date: '2026-12-01', items: [{ id: 'l', inventoryItemId: 'i', warehouseId: 'w', itemName: 'Beras', quantity: 5, unit: 'Kg', ...line }],
  } as unknown as PendingDO, false);

  it('names goods billed at Rp 0, by price or by a 100% discount, unless the Sales Order gave them free', () => {
    expect(rowsWithoutPrice(rows({ price: null }))).toEqual([1]);
    expect(rowsWithoutPrice(rows({ price: '1000', priceDiscount: '100' }))).toEqual([1]);
    expect(rowsWithoutPrice(rows({ price: '1000' }))).toEqual([]);
    expect(rowsWithoutPrice(rows({ salesOrderItem: { rate: '0', discount: '0' } }))).toEqual([]);
    expect(rowsWithoutPrice(rows({ salesOrderItem: { rate: '1000', discount: '100' } }))).toEqual([]);
    expect(rowsWithoutPrice([{ ...rows({ price: null })[0]!, deliveryOrderItemId: null }])).toEqual([]);
  });
});
