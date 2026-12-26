import { describe, expect, it } from 'vitest';
import { invoiceAmountPaid } from './invoiceAmountPaid';

const invoice = { status: 'Paid', grandTotal: '14760225', outstanding: '0' };

describe('invoiceAmountPaid (UI audit finding 6)', () => {
  it('leaves out what a return or a receivable adjustment settled', () => {
    expect(invoiceAmountPaid(invoice)).toBe(14_760_225);
    expect(invoiceAmountPaid({ ...invoice, returnedAmount: '5760225', adjustedAmount: '500.5' })).toBe(8_999_499.5);
  });

  it('is 0 for a cancelled invoice', () => {
    expect(invoiceAmountPaid({ ...invoice, status: 'Cancelled' })).toBe(0);
  });
});
