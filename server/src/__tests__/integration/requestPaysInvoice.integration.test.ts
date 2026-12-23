/**
 * Integration test: a payment request that pays a purchase invoice (PR-10.P5b, E8-R10). Fixture year
 * 2470, through the payment request and payment routes; every test ends with assertArApClean of both
 * Suppliers.
 * - an invoice of 5 jt paid through a request: the payable falls by 5 jt, nothing is left, and the
 *   expense stays 5 jt, not 10 jt;
 * - cancelling the payment from the request restores the invoice and the request; the Payments module
 *   refuses it, and it needs doc.cancel;
 * - an invoice paid between the approval and the payment is refused, also when only a part is left;
 * - who and what may name an invoice; parts of one invoice through two requests.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
// Sent after the response, when the rollback transaction may be gone.
vi.mock('../../services/paymentRequestNotify', () => ({ dispatchPaymentRequestEvents: vi.fn(async () => undefined) }));

import paymentRequestsRouter from '../../routes/paymentRequests';
import paymentsRouter from '../../routes/payments';
import type { PaymentRequestInput } from '../../services/paymentRequestService';
import { systemAccounts } from '../../services/systemAccounts';
import { assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2470;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface User { userId: string; role: string }
interface World extends PaymentFlowWorld {
  requester: User;
  /** Verifies and pays, without doc.cancel. */
  finance: User;
  /** Finance with doc.cancel. */
  voider: User;
  typeId: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const flow = await createPaymentFlowWorld(tx, Y);
      await tx.approvalRule.updateMany({ where: { documentType: 'PaymentRequest' }, data: { isActive: false } });
      const w: World = {
        ...flow,
        requester: await createCapUser(tx, [], { perms: { purchase_invoice: 'view' } }),
        finance: await createCapUser(tx, [], { perms: { payment_request: 'edit' } }),
        voider: await createCapUser(tx, ['doc.cancel'], { perms: { payment_request: 'edit', payment: 'edit' } }),
        typeId: await requestType(tx, 'VENDOR_PAYMENT'),
      };
      await fn(tx, w);
      await assertArApClean(tx, [w.supplierA.id, w.supplierB.id]);
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const requestType = async (tx: Tx, kind: string): Promise<string> =>
  (await tx.paymentRequestType.create({ data: { code: `ITPI-${Math.random().toString(36).slice(2, 10)}`, name: 'IT-PI', kind } })).id;

const call = (method: 'get' | 'post' | 'put', path: string, user: User, id?: string, body?: unknown): Promise<RouteResult> =>
  callRoute(paymentRequestsRouter, method, path, { params: id ? { id } : undefined, body, userId: user.userId, role: user.role });

type Over = Partial<PaymentRequestInput>;
const bodyOf = (w: World, invoiceId: string, over: Over = {}): PaymentRequestInput => ({
  typeId: w.typeId, payeeKind: 'VENDOR', partyId: w.supplierA.id, payeeName: 'IT-PI Supplier', purpose: 'Bayar tagihan jasa',
  purchaseInvoiceId: invoiceId, invoiceAmount: 5 * JT, lines: [], ...over,
});

async function submitted(w: World, invoiceId: string, over: Over = {}): Promise<string> {
  const draft = await call('post', '/', w.requester, undefined, bodyOf(w, invoiceId, over));
  expect(draft, JSON.stringify(draft.body)).toMatchObject({ status: 201 });
  const sent = await call('post', '/:id/submit', w.requester, draft.body.id);
  expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 200, body: { status: 'PENDING_FINANCE' } });
  return draft.body.id;
}
const approve = (w: World, id: string) => call('post', '/:id/approve', w.finance, id, {});
const payRequest = (w: World, id: string) =>
  call('post', '/:id/pay', w.finance, id, { cashAccountId: w.accounts.cash.id, paymentDate: `${Y}-05-20`, reference: 'TRF-1' });

async function approved(w: World, invoiceId: string, over: Over = {}): Promise<string> {
  const id = await submitted(w, invoiceId, over);
  // The request pays this very invoice, so Finance is not asked whether it is a duplicate bill.
  expect(await approve(w, id)).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
  return id;
}

/** Debit less credit of the active ledger rows, in jt. */
async function balance(tx: Tx, where: { accountId: string; partyId?: string }): Promise<number> {
  const { _sum } = await tx.accountingLedgerEntry.aggregate({ where: { ...where, isCancelled: false }, _sum: { debit: true, credit: true } });
  return (Number(_sum.debit ?? 0) - Number(_sum.credit ?? 0)) / JT;
}
const positions = async (tx: Tx, w: World, invoiceId: string) => {
  const ap = await systemAccounts.getAccount('AP');
  const invoice = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return {
    payable: 0 - (await balance(tx, { accountId: ap.id, partyId: w.supplierA.id })),
    expense: await balance(tx, { accountId: w.accounts.expense.id }),
    outstanding: Number(invoice.outstanding) / JT,
    status: invoice.status,
  };
};

d('a payment request for a purchase invoice', () => {
  it('5 jt: the payable falls by 5 jt, nothing is left and the expense stays 5 jt', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await purchaseInvoice(tx, w, { day: `${Y}-03-10`, amount: 5 * JT });
      expect(await positions(tx, w, invoice.id)).toEqual({ payable: 5, expense: 5, outstanding: 5, status: 'Submitted' });
      const id = await approved(w, invoice.id);
      expect((await call('get', '/:id', w.finance, id)).body).toMatchObject({
        totalAmount: expect.anything(), vendorInvoiceNo: null, warnings: [], duplicateBills: [],
        purchaseInvoice: { invoiceNumber: invoice.invoiceNumber }, actions: { pay: true, verify: false },
      });
      const cashBefore = await balance(tx, { accountId: w.accounts.cash.id });

      expect(await payRequest(w, id)).toMatchObject({ status: 200, body: { status: 'PAID', settlementStatus: null } });
      expect(await positions(tx, w, invoice.id)).toEqual({ payable: 0, expense: 5, outstanding: 0, status: 'Paid' });
      expect(await balance(tx, { accountId: w.accounts.cash.id }) - cashBefore).toBeCloseTo(-5, 6);

      const request = await tx.paymentRequest.findUniqueOrThrow({ where: { id }, include: { payment: { include: { allocations: true, journalEntry: true } } } });
      expect(request).toMatchObject({
        journalEntryId: null, paymentReference: 'TRF-1',
        payment: { paymentType: 'Pay', status: 'Submitted', referenceNo: 'TRF-1', createdBy: w.finance.userId, notes: expect.stringContaining(request.number) },
      });
      expect(request.payment!.allocations).toMatchObject([{ invoiceType: 'PurchaseInvoice', invoiceId: invoice.id }]);
      expect((await call('get', '/:id', w.finance, id)).body).toMatchObject({
        payment: { paymentNumber: request.payment!.paymentNumber }, journalEntry: { entryNumber: request.payment!.journalEntry!.entryNumber },
      });
      expect(await payRequest(w, id)).toMatchObject({ status: 400 });
    });
  });

  it('cancelling the payment restores the invoice and the request, only from the request and with doc.cancel', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await purchaseInvoice(tx, w, { day: `${Y}-03-10`, amount: 5 * JT });
      const id = await approved(w, invoice.id);
      await payRequest(w, id);
      const { paymentId, number } = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });

      const fromPayments = await callRoute(paymentsRouter, 'post', '/:id/cancel', {
        params: { id: paymentId! }, body: { reason: 'Salah transfer' }, userId: w.voider.userId, role: w.voider.role,
      });
      expect(fromPayments).toMatchObject({ status: 400, body: { code: 'PAYMENT_OF_REQUEST', error: expect.stringContaining(number) } });
      const reason = { reason: 'Salah transfer' };
      expect((await call('get', '/:id', w.finance, id)).body.actions.cancelPayment).toBe(false);
      expect(await call('post', '/:id/cancel-payment', w.finance, id, reason)).toMatchObject({ status: 400, body: { error: expect.stringContaining('doc.cancel') } });
      expect(await positions(tx, w, invoice.id)).toMatchObject({ payable: 0, outstanding: 0 });

      expect((await call('get', '/:id', w.voider, id)).body.actions.cancelPayment).toBe(true);
      expect(await call('post', '/:id/cancel-payment', w.voider, id, reason)).toMatchObject({ status: 200, body: { status: 'APPROVED', paymentId: null } });
      expect(await positions(tx, w, invoice.id)).toEqual({ payable: 5, expense: 5, outstanding: 5, status: 'Submitted' });
      expect(await tx.payment.findUniqueOrThrow({ where: { id: paymentId! }, include: { journalEntry: true } })).toMatchObject({
        status: 'Cancelled', cancelledById: w.voider.userId, cancelReason: 'Salah transfer', journalEntry: { status: 'Cancelled' },
      });

      // Ready to pay again, with a new Payment.
      expect(await payRequest(w, id)).toMatchObject({ status: 200, body: { status: 'PAID' } });
      expect((await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).paymentId).not.toBe(paymentId);
      expect(await positions(tx, w, invoice.id)).toMatchObject({ payable: 0, expense: 5, outstanding: 0 });
    });
  });

  it.each([
    ['paid', 5, 'PR_INVOICE_NOT_OPEN'],
    ['partly paid', 2, 'PR_INVOICE_OVER_OUTSTANDING'],
  ])('an invoice %s between the approval and the payment is refused', async (_label, paid, code) => {
    await inWorld(async (tx, w) => {
      const invoice = await purchaseInvoice(tx, w, { day: `${Y}-03-10`, amount: 5 * JT });
      const id = await approved(w, invoice.id);
      const waiting = await submitted(w, invoice.id);
      await pay(tx, w, { day: `${Y}-05-19`, amount: paid * JT });
      expect(await payRequest(w, id)).toMatchObject({ status: 400, body: { code } });
      expect(await approve(w, waiting)).toMatchObject({ status: 400, body: { code } });
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'APPROVED', paymentId: null });
      expect(await tx.payment.count({ where: { partyId: w.supplierA.id } })).toBe(1);
      expect(await positions(tx, w, invoice.id)).toMatchObject({ payable: 5 - paid, outstanding: 5 - paid });
    });
  });

  it('refuses an amount above what is left, expense lines, another Supplier, another type and a user who may not see invoices', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await purchaseInvoice(tx, w, { day: `${Y}-03-10`, amount: 5 * JT });
      const create = (over: Over, user = w.requester) => call('post', '/', user, undefined, bodyOf(w, invoice.id, over));
      const invalid = { status: 400, body: { code: 'PR_INVOICE_REQUEST_INVALID' } };
      expect(await create({ invoiceAmount: 5 * JT + 0.01 })).toMatchObject({ status: 400, body: { code: 'PR_INVOICE_OVER_OUTSTANDING' } });
      expect(await create({ invoiceAmount: null })).toMatchObject(invalid);
      expect(await create({ lines: [{ description: 'Jasa', amount: 5 * JT }] })).toMatchObject(invalid);
      expect(await create({ partyId: w.supplierB.id })).toMatchObject(invalid);
      expect(await create({ payeeKind: 'EMPLOYEE', partyId: null })).toMatchObject(invalid);
      expect(await create({ typeId: await requestType(tx, 'OTHER') })).toMatchObject(invalid);
      expect(await create({}, w.finance)).toMatchObject({ status: 403, body: { code: 'PR_INVOICE_FORBIDDEN' } });
    });
  });

  it('two requests pay one invoice in parts, each warned about the other; a draft can go back to expense lines', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await purchaseInvoice(tx, w, { day: `${Y}-03-10`, amount: 5 * JT });
      const first = await approved(w, invoice.id, { invoiceAmount: 2 * JT });
      const second = await approved(w, invoice.id, { invoiceAmount: 3 * JT });
      const { number } = await tx.paymentRequest.findUniqueOrThrow({ where: { id: first } });
      expect((await call('get', '/:id', w.finance, second)).body.warnings).toEqual([expect.stringContaining(number)]);
      expect(await payRequest(w, first)).toMatchObject({ status: 200 });
      expect(await positions(tx, w, invoice.id)).toMatchObject({ payable: 3, outstanding: 3, status: 'PartiallyPaid' });
      expect((await call('get', '/:id', w.finance, second)).body.warnings).toEqual([]);
      expect(await payRequest(w, second)).toMatchObject({ status: 200 });
      expect(await positions(tx, w, invoice.id)).toMatchObject({ payable: 0, expense: 5, outstanding: 0, status: 'Paid' });

      const next = await purchaseInvoice(tx, w, { day: `${Y}-04-10`, amount: 5 * JT });
      const draft = await call('post', '/', w.requester, undefined, bodyOf(w, next.id));
      const lines = [{ description: 'Jasa', amount: JT, expenseAccountId: w.accounts.expense.id, expenseDate: `${Y}-04-12` }];
      expect(await call('put', '/:id', w.requester, draft.body.id, bodyOf(w, next.id, { purchaseInvoiceId: null, vendorInvoiceNo: 'INV-1', lines }))).toMatchObject({
        status: 200, body: { purchaseInvoiceId: null, vendorInvoiceNo: 'INV-1' },
      });
      expect(Number((await tx.paymentRequest.findUniqueOrThrow({ where: { id: draft.body.id } })).totalAmount)).toBe(JT);
    });
  });
});

it('the loose SQL pair repeats the folder block word for word', () => {
  const migrations = join(__dirname, '../../../prisma/migrations');
  const blockOf = (file: string) => {
    const text = readFileSync(join(migrations, file), 'utf8');
    return text.slice(text.indexOf('DO $payment_request_pay_invoice$')).trim();
  };
  const name = '20261204740000_payment_request_pay_invoice';
  expect(blockOf(`${name}/migration.sql`)).toMatch(/^DO \$payment_request_pay_invoice\$[\s\S]+\$payment_request_pay_invoice\$;$/);
  expect(blockOf(`${name}_loose.sql`)).toBe(blockOf(`${name}/migration.sql`));
});
