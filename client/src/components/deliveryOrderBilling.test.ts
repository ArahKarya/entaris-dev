import { describe, expect, it } from 'vitest';
import { canBill, canCancelNote, canEditNote, isReleased, type NoteUse } from './deliveryOrderBilling';

const note = (more: Partial<NoteUse> = {}): NoteUse => ({ status: 'Submitted', noteType: 'SALES', billingStatus: 'Unbilled', invoice: null, items: [{ qtyInvoiced: '0' }], ...more });

describe('what a Surat Jalan can still do', () => {
  it('is billed while a sale has a rest', () => {
    expect((['Unbilled', 'Partial', 'Billed', 'NotBillable', 'Closed'] as const).filter((billingStatus) => canBill(note({ billingStatus })))).toEqual(['Unbilled', 'Partial']);
    expect(canBill(note({ status: 'Cancelled' }))).toBe(false);
  });

  it('is changed or cancelled only while nothing of it is billed, returned or closed', () => {
    expect(canEditNote(note())).toBe(true);
    for (const items of [[{ qtyInvoiced: '1.000' }], [{ qtyReturnedUnbilled: 2 }], [{ qtyClosed: 0.5 }]]) {
      expect([canCancelNote(note({ items })), canEditNote(note({ items }))]).toEqual([false, false]);
    }
    expect(canCancelNote(note({ invoice: { id: 'i' } }))).toBe(false);
  });

  it('a released sale can only be cancelled; a sample can be changed', () => {
    const released = note({ billingStatus: 'NotBillable' });
    expect([isReleased(released), canCancelNote(released), canEditNote(released)]).toEqual([true, true, false]);
    const sample = note({ noteType: 'SAMPLE', billingStatus: 'NotBillable' });
    expect([isReleased(sample), canEditNote(sample)]).toEqual([false, true]);
  });
});
