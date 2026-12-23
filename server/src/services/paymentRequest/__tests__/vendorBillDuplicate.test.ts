import { describe, expect, it, vi } from 'vitest';
import { asInvoiceNoConflict, isSimilarAmount, unconfirmedVendorBills, vendorBillWarnings, type VendorBillRequest } from '../vendorBillDuplicate';

const request = (over: Partial<VendorBillRequest> = {}): VendorBillRequest => ({
  id: 'pr-1', number: 'PP-1', status: 'PENDING_FINANCE', payeeKind: 'VENDOR', partyId: 'p-1', totalAmount: { toString: () => '5000000' },
  submittedAt: new Date('2026-10-10T18:00:00Z'), createdAt: new Date('2026-10-01T03:00:00Z'), duplicateAckInvoices: null, purchaseInvoiceId: null, type: { kind: 'VENDOR_PAYMENT' }, ...over,
});

const db = (days: Array<string | null>) => {
  const findMany = vi.fn(async (_args: { where: Record<string, unknown> }) => []);
  const lines = days.map((d) => ({ expenseDate: d ? new Date(`${d}T00:00:00Z`) : null }));
  return { findMany, tx: { paymentRequestLine: { findMany: async () => lines }, purchaseInvoice: { findMany } } as never };
};

describe('isSimilarAmount', () => {
  it.each([
    ['5000000', '5050000', true],
    ['5050000', '5000000', true],
    ['5000000', '5060000', false],
    ['100.01', '100.01', true],
  ])('%s and %s: %s', (a, b, similar) => expect(isSimilarAmount(a, b)).toBe(similar));
});

describe('unconfirmedVendorBills', () => {
  it('looks from 60 days before the first expense date to 60 days after the last one, without the confirmed invoices', async () => {
    const { tx, findMany } = db(['2026-12-05', '2026-10-01', null, '2026-11-03']);
    await unconfirmedVendorBills(tx, request({ duplicateAckInvoices: 'PI-1, PI-2' }));
    expect(findMany.mock.calls[0]![0].where).toMatchObject({
      partyId: 'p-1',
      invoiceNumber: { notIn: ['PI-1', 'PI-2'] },
      date: { gte: new Date('2026-08-01T17:00:00Z'), lt: new Date('2027-02-03T17:00:00Z') },
    });
  });

  it('counts from the WIB day of the submission when no line has a date', async () => {
    const { tx, findMany } = db([null]);
    await unconfirmedVendorBills(tx, request());
    // 11 October in WIB, 60 days either way.
    expect(findMany.mock.calls[0]![0].where).toMatchObject({ date: { gte: new Date('2026-08-11T17:00:00Z'), lt: new Date('2026-12-10T17:00:00Z') } });
  });

  it.each([
    ['an employee payee', { payeeKind: 'EMPLOYEE', partyId: null }],
    ['an advance', { type: { kind: 'CASH_ADVANCE' } }],
    ['a paid request', { status: 'PAID' }],
  ])('does not look for %s', async (_label, over) => {
    const { tx, findMany } = db(['2026-10-05']);
    expect(await unconfirmedVendorBills(tx, request(over))).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});

it('no match gives no warning', () => expect(vendorBillWarnings([])).toEqual([]));

it('only the invoice number index becomes VENDOR_INVOICE_NO_USED', () => {
  const taken = { code: 'P2002', message: 'Unique constraint failed on payment_requests_party_id_vendor_invoice_no_key' };
  expect(asInvoiceNoConflict(taken)).toMatchObject({ code: 'VENDOR_INVOICE_NO_USED' });
  const number = { code: 'P2002', message: 'Unique constraint failed on the fields: (`number`)' };
  expect(asInvoiceNoConflict(number)).toBe(number);
});
