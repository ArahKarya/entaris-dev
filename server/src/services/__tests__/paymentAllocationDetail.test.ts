import { describe, expect, it, vi } from 'vitest';
import { foldRefundRowsIntoSources, foldRevisionCreditRows, netOfRefundRows, PAYMENT_ALLOCATION_PAYMENT_SELECT, withAllocationInvoiceNumbers, withCashAccountFlags } from '../paymentAllocationDetail';

function makeDb() {
  return {
    salesInvoice: { findMany: vi.fn(async () => [{ id: 's-1', invoiceNumber: 'SI-202610-0001' }]) },
    purchaseInvoice: { findMany: vi.fn(async () => [{ id: 'p-1', invoiceNumber: 'PI-202610-0007' }]) },
  };
}
const asDb = (db: ReturnType<typeof makeDb>) => db as unknown as Parameters<typeof withAllocationInvoiceNumbers>[0];

describe('withAllocationInvoiceNumbers', () => {
  it('resolves each allocation to its sales or purchase invoice number', async () => {
    const db = makeDb();
    const allocations = [
      { id: 'a1', invoiceType: 'SalesInvoice', invoiceId: 's-1', allocatedAmount: 10 },
      { id: 'a2', invoiceType: 'PurchaseInvoice', invoiceId: 'p-1', allocatedAmount: 20 },
      { id: 'a3', invoiceType: 'PurchaseInvoice', invoiceId: 'p-missing', allocatedAmount: 5 },
    ];
    const out = await withAllocationInvoiceNumbers(asDb(db), allocations);
    expect(out.map((a) => a.invoiceNumber)).toEqual(['SI-202610-0001', 'PI-202610-0007', null]);
    expect(out[0]).toMatchObject({ id: 'a1', allocatedAmount: 10 });
    expect(allocations[0]).not.toHaveProperty('invoiceNumber');
    expect(db.purchaseInvoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['p-1', 'p-missing'] } } }),
    );
  });

  it('does not match ids across invoice types', async () => {
    const db = makeDb();
    const out = await withAllocationInvoiceNumbers(asDb(db), [{ invoiceType: 'PurchaseInvoice', invoiceId: 's-1' }]);
    expect(out[0].invoiceNumber).toBeNull();
    expect(db.salesInvoice.findMany).not.toHaveBeenCalled();
  });

  it('skips lookups for a payment without allocations', async () => {
    const db = makeDb();
    expect(await withAllocationInvoiceNumbers(asDb(db), [])).toEqual([]);
    expect(db.salesInvoice.findMany).not.toHaveBeenCalled();
    expect(db.purchaseInvoice.findMany).not.toHaveBeenCalled();
  });
});

describe('PAYMENT_ALLOCATION_PAYMENT_SELECT', () => {
  it('includes the account, splits, notes and status the invoice PDF needs', () => {
    expect(PAYMENT_ALLOCATION_PAYMENT_SELECT).toMatchObject({
      notes: true,
      status: true,
      sourcePaymentId: true,
      account: { select: { accountNumber: true, name: true, rootType: true } },
      splits: { select: { amount: true, account: { select: { accountNumber: true } } } },
    });
  });
});

describe('foldRefundRowsIntoSources', () => {
  const row = (id: string, paymentId: string, amount: string, sourcePaymentId: string | null = null) =>
    ({ id, paymentId, allocatedAmount: amount, payment: { id: paymentId, paymentNumber: paymentId.toUpperCase(), sourcePaymentId } });
  const shape = (rows: ReturnType<typeof row>[]) => rows.map((r) => [r.id, r.allocatedAmount.toString()]);

  it('subtracts a refund row from its source payment, as the invoice detail showed before (10 jt - 3 jt)', () => {
    const rows = [row('a1', 'pay-1', '10000000'), row('a2', 'pay-2', '-3000000', 'pay-1')];
    const out = foldRefundRowsIntoSources(rows);
    expect(shape(out)).toEqual([['a1', '7000000']]);
    expect(out[0]!.payment.paymentNumber).toBe('PAY-1');
    expect(rows[0]!.allocatedAmount).toBe('10000000');
  });

  it('sums several refunds and drops a source refunded in full', () => {
    expect(shape(foldRefundRowsIntoSources([
      row('a1', 'pay-1', '100.00'), row('a2', 'pay-2', '-99.99', 'pay-1'), row('a3', 'pay-3', '50.00'),
    ]))).toEqual([['a1', '0.01'], ['a3', '50.00']]);
    expect(shape(foldRefundRowsIntoSources([
      row('a1', 'pay-1', '100.00'), row('a2', 'pay-2', '-99.99', 'pay-1'), row('a3', 'pay-3', '-0.01', 'pay-1'),
    ]))).toEqual([]);
  });

  it('carries what one source row cannot hold to its next row on the invoice', () => {
    expect(shape(foldRefundRowsIntoSources([
      row('a1', 'pay-1', '40'), row('a2', 'pay-1', '60'), row('a3', 'pay-2', '-70', 'pay-1'),
    ]))).toEqual([['a2', '30']]);
  });

  it('leaves rows without a refund untouched, and a negative row whose source is not listed', () => {
    const rows = [row('a1', 'pay-1', '25'), row('a2', 'pay-9', '-5', 'pay-gone')];
    const out = foldRefundRowsIntoSources(rows);
    expect(out[0]).toBe(rows[0]);
    expect(shape(out)).toEqual([['a1', '25'], ['a2', '-5']]);
  });
});

describe('netOfRefundRows', () => {
  const own = (id: string, invoiceId: string, amount: string, invoiceType = 'SalesInvoice') =>
    ({ id, paymentId: 'pay-1', invoiceType, invoiceId, allocatedAmount: amount });
  const back = (invoiceId: string, amount: string, invoiceType = 'SalesInvoice') => ({ invoiceType, invoiceId, allocatedAmount: amount });
  const shape = (rows: ReturnType<typeof own>[]) => rows.map((r) => [r.id, r.allocatedAmount.toString()]);

  it('shows a Receive refunded in part at its net, per invoice (10 jt - 3 jt), as the invoice detail does', () => {
    const rows = [own('a1', 'inv-1', '10000000'), own('a2', 'inv-2', '5000000')];
    const out = netOfRefundRows(rows, [back('inv-1', '-3000000')]);
    expect(shape(out)).toEqual([['a1', '7000000'], ['a2', '5000000']]);
    expect(rows[0]!.allocatedAmount).toBe('10000000');
  });

  it('drops a target refunded in full and keeps an opening bucket apart from an invoice of the same id', () => {
    expect(shape(netOfRefundRows(
      [own('a1', 'inv-1', '100.00'), own('a2', 'party-1', '20', 'OpeningReceivable')],
      [back('inv-1', '-99.99'), back('inv-1', '-0.01'), back('party-1', '-5', 'OpeningReceivable')],
    ))).toEqual([['a2', '15']]);
  });

  it('returns the rows as they are without refunds', () => {
    const rows = [own('a1', 'inv-1', '25')];
    expect(netOfRefundRows(rows, [])).toEqual(rows);
  });
});

describe('withCashAccountFlags', () => {
  // Matched by account id only: 'kas-10' (1.1.10) shares the number prefix of 'kas' (1.1.1) and is not cash.
  const cashIds = ['kas', 'kas-lain'];
  it('flags the payment account and each split account by CASH account id without touching the input', () => {
    const rows = [{
      id: 'a1', allocatedAmount: 60,
      payment: {
        id: 'p1',
        account: { id: 'kas', accountNumber: '1.1.1', name: 'Kas' },
        splits: [
          { amount: 99, account: { id: 'kas', accountNumber: '1.1.1', name: 'Kas' } },
          { amount: 1, account: { id: 'komisi', accountNumber: '6.10', name: 'Komisi' } },
          { amount: 2, account: { id: 'kas-lain', accountNumber: '9.9', name: 'Kas lain' } },
          { amount: 3, account: { id: 'kas-10', accountNumber: '1.1.10', name: 'Bank BNI' } },
        ],
      },
    }];
    const out = withCashAccountFlags(rows, cashIds);
    expect(out[0].payment.account).toEqual({ id: 'kas', accountNumber: '1.1.1', name: 'Kas', isCash: true });
    expect(out[0].payment.splits.map((s) => [s.amount, (s.account as { isCash?: boolean }).isCash])).toEqual([[99, true], [1, false], [2, true], [3, false]]);
    expect(out[0]).toMatchObject({ id: 'a1', allocatedAmount: 60 });
    expect(rows[0].payment.account).not.toHaveProperty('isCash');
    expect(rows[0].payment.splits[1].account).not.toHaveProperty('isCash');
  });

  it('keeps a missing payment account as it is', () => {
    const out = withCashAccountFlags([{ payment: { account: null, splits: [] } }], cashIds);
    expect(out[0].payment).toEqual({ account: null, splits: [] });
  });
});

describe('foldRevisionCreditRows', () => {
  const row = (id: string, paymentId: string, amount: string, paymentType: string) =>
    ({ id, paymentId, allocatedAmount: amount, payment: { paymentType, sourcePaymentId: null } });

  it('shows a revision credit once at its net (−6 jt + 3 jt released), marked, and the payments unmarked', () => {
    const out = foldRevisionCreditRows([
      row('a1', 'pay-1', '5000000', 'Pay'),
      row('c1', 'credit-1', '-6000000', 'VendorDeposit'),
      row('c2', 'credit-1', '3000000', 'VendorDeposit'),
    ]);
    expect(out.map((r) => [r.id, r.allocatedAmount.toString(), r.isRevisionCredit])).toEqual([
      ['a1', '5000000', false],
      ['c1', '-3000000', true],
    ]);
  });

  it('drops a credit whose rows net to 0', () => {
    expect(foldRevisionCreditRows([row('c1', 'credit-1', '-1', 'VendorDeposit'), row('c2', 'credit-1', '1', 'VendorDeposit')])).toEqual([]);
  });
});
