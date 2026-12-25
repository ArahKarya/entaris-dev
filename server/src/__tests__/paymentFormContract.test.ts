// The bodies the payment form builds (client/src/lib/paymentBody.ts) against the schemas that receive
// them. The form's own tests mock the API, so a field the server requires can be missing there unseen.
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { CreatePaymentSchema, RefundCustomerDepositSchema, RefundVendorDepositSchema } from '../utils/schemas';

type Build = (values: Record<string, unknown>) => Record<string, unknown>;
let form: { paymentBody: Build; depositRefundBody: Build };

beforeAll(async () => {
  // A computed path: the client is outside this project's rootDir.
  form = await import(path.resolve(__dirname, '../../../client/src/lib/paymentBody.ts'));
});

const INVOICE_A = '7f0c1a52-0d5e-4b39-9f0e-0a5b1f7f4a01';
const INVOICE_B = '7f0c1a52-0d5e-4b39-9f0e-0a5b1f7f4a02';
const CASH = '7f0c1a52-0d5e-4b39-9f0e-0a5b1f7f4a03';
const values = {
  date: '2026-12-25',
  partyId: 'party-1',
  amount: 7_000_000,
  accountId: CASH,
  referenceNo: '',
  notes: '',
  openInvoices: [
    { id: INVOICE_A, invoiceNumber: 'INV-A', date: '2026-12-01', outstanding: '5000000' },
    { id: INVOICE_B, invoiceNumber: 'INV-B', date: '2026-12-02', outstanding: '5000000' },
  ],
  allocationLines: { [INVOICE_A]: 5_000_000, [INVOICE_B]: 1_000_000 },
  depositChosen: false,
  splits: null,
  refundSourcePaymentId: '',
};

/** Parsed by the schema, with nothing the form sent dropped or changed on the way. */
function accepted(schema: ZodType, body: Record<string, unknown>) {
  const result = schema.safeParse(body);
  expect(result.error?.issues ?? []).toEqual([]);
  expect(result.data).toEqual(body);
}

describe('payment form bodies', () => {
  it.each([
    ['Receive', 'SalesInvoice'],
    ['Pay', 'PurchaseInvoice'],
  ])('%s: a payment linked to Invoices names them as %s', (paymentType, invoiceType) => {
    const body = form.paymentBody({ ...values, paymentType });
    accepted(CreatePaymentSchema, body);
    expect(body.allocations).toEqual([
      { invoiceType, invoiceId: INVOICE_A, amount: 5_000_000 },
      { invoiceType, invoiceId: INVOICE_B, amount: 1_000_000 },
    ]);
  });

  it.each(['Receive', 'Pay'])('%s: nothing linked, the rest kept as a deposit', (paymentType) => {
    const body = form.paymentBody({ ...values, paymentType, allocationLines: {}, depositChosen: true });
    accepted(CreatePaymentSchema, body);
    expect(body).toMatchObject({ allocations: [], overpayment: 'deposit' });
  });

  it('split over accounts, with a reference and notes', () => {
    accepted(CreatePaymentSchema, form.paymentBody({
      ...values,
      paymentType: 'Receive',
      referenceNo: 'TRF-1',
      notes: 'Pelunasan',
      splits: [{ accountId: CASH, amount: 6_860_000, notes: '' }, { accountId: 'acc-pph', amount: 140_000, notes: 'PPh 23' }],
    }));
  });

  it.each(['VendorRefund', 'CustomerRefund'])('%s: names the payment it gives back and links no Invoice', (paymentType) => {
    const body = form.paymentBody({ ...values, paymentType, refundSourcePaymentId: 'pay-1' });
    accepted(CreatePaymentSchema, body);
    expect(body).not.toHaveProperty('allocations');
  });

  it.each([
    ['Supplier', RefundVendorDepositSchema],
    ['Customer', RefundCustomerDepositSchema],
  ])('refund of a %s deposit', (_side, schema) => {
    accepted(schema, form.depositRefundBody({ date: values.date, amount: 1_000_000, accountId: CASH, notes: null }));
  });
});
