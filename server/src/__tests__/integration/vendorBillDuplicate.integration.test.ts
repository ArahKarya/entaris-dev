/**
 * Integration test: vendor invoice numbers and duplicate bills on payment requests (PR-10.P4, E8-R10,
 * open question #16). Fixture year 2469, through the payment request routes; rollback tests end with
 * assertArApClean of both Suppliers.
 * - an open purchase invoice of 5 jt and a request of 5 jt to the same Supplier: the requester is
 *   warned, Finance is refused (409) until the invoice is confirmed with a reason, which is stored;
 * - 1% and 60 days are the limits, counted from the first and the last expense day; what is left of a partly paid invoice counts, a paid one does not;
 * - an invoice posted after the approval stops the payment; a resubmitted request is confirmed again;
 * - a number is used once per Supplier, ignoring case, until its request is rejected or cancelled, also
 *   when two requests take it at the same moment (committed, removed again).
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
import { createPaymentRequestInTx, updatePaymentRequestInTx, type PaymentRequestInput } from '../../services/paymentRequestService';
import type { Actor } from '../../services/paymentRequestRules';
import { systemAccounts } from '../../services/systemAccounts';
import { assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2469;
const JT = 1_000_000;
const REASON = 'Ongkos angkut kedua, bukan tagihan yang sama';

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
  finance: User;
  typeId: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const flow = await createPaymentFlowWorld(tx, Y);
      await tx.approvalRule.updateMany({ where: { documentType: 'PaymentRequest' }, data: { isActive: false } });
      const type = await tx.paymentRequestType.create({ data: { code: `ITVB-${Math.random().toString(36).slice(2, 10)}`, name: 'IT-VB', kind: 'VENDOR_PAYMENT' } });
      const w: World = { ...flow, requester: await createCapUser(tx, []), finance: await createCapUser(tx, [], { perms: { payment_request: 'edit' } }), typeId: type.id };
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

let seq = 0;
const bodyOf = (w: Pick<World, 'typeId' | 'supplierA'> & { accounts: { expense: { id: string } } }, over: Partial<PaymentRequestInput> & { amount?: number; day?: string } = {}): PaymentRequestInput => {
  const { amount = 5 * JT, day = `${Y}-03-12`, ...rest } = over;
  return {
    typeId: w.typeId,
    payeeKind: 'VENDOR',
    partyId: w.supplierA.id,
    payeeName: 'IT-VB Supplier',
    purpose: 'Jasa angkut',
    vendorInvoiceNo: `INV-${++seq}`,
    lines: [{ description: 'Jasa angkut', amount, expenseAccountId: w.accounts.expense.id, expenseDate: day }],
    ...rest,
  };
};

const call = (method: 'get' | 'post' | 'put', path: string, user: User, id?: string, body?: unknown): Promise<RouteResult> =>
  callRoute(paymentRequestsRouter, method, path, { params: id ? { id } : undefined, body, userId: user.userId, role: user.role });

async function draft(w: World, over: Parameters<typeof bodyOf>[1] = {}): Promise<string> {
  const res = await call('post', '/', w.requester, undefined, bodyOf(w, over));
  expect(res, JSON.stringify(res.body)).toMatchObject({ status: 201 });
  return res.body.id;
}
const submit = (w: World, id: string) => call('post', '/:id/submit', w.requester, id);
const approve = (w: World, id: string, body: object = {}) => call('post', '/:id/approve', w.finance, id, body);
const payRequest = (w: World, id: string, body: object = {}) =>
  call('post', '/:id/pay', w.finance, id, { cashAccountId: w.accounts.cash.id, paymentDate: `${Y}-05-20`, ...body });

async function submitted(w: World, over: Parameters<typeof bodyOf>[1] = {}): Promise<string> {
  const id = await draft(w, over);
  expect(await submit(w, id)).toMatchObject({ status: 200, body: { status: 'PENDING_FINANCE' } });
  return id;
}
const billOf = async (tx: Tx, w: World, day: string, amount: number) => (await purchaseInvoice(tx, w, { day, amount })).invoiceNumber;

d('a request that looks like an open purchase invoice', () => {
  it('5 jt open, 5 jt requested: a warning for the requester, a refusal for Finance until confirmed with a reason', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await billOf(tx, w, `${Y}-03-10`, 5 * JT);
      const id = await draft(w);
      expect(await submit(w, id)).toMatchObject({ status: 200, body: { warnings: [expect.stringContaining(invoice)] } });

      expect((await call('get', '/:id', w.requester, id)).body).toMatchObject({ warnings: [expect.stringContaining(invoice)], duplicateBills: [] });
      expect((await call('get', '/:id', w.finance, id)).body).toMatchObject({
        duplicateBills: [{ invoiceNumber: invoice, date: `${Y}-03-10`, grandTotal: '5000000.00', outstanding: '5000000.00' }],
      });

      const refused = { status: 409, body: { code: 'VENDOR_BILL_DUPLICATE', error: expect.stringContaining(invoice) } };
      expect(await approve(w, id)).toMatchObject(refused);
      expect(await approve(w, id, { duplicateReason: REASON })).toMatchObject(refused);
      expect(await approve(w, id, { duplicateInvoices: [invoice] })).toMatchObject(refused);
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'PENDING_FINANCE', duplicateAckBy: null });

      expect(await approve(w, id, { duplicateReason: REASON, duplicateInvoices: [invoice] })).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
        duplicateAckInvoices: invoice, duplicateAckReason: REASON, duplicateAckBy: w.finance.userId, duplicateAckAt: expect.any(Date),
      });
      const history = await tx.paymentRequestHistory.findMany({ where: { paymentRequestId: id, action: 'DUPLICATE_ACK' } });
      expect(history).toMatchObject([{ actorId: w.finance.userId, note: `${invoice}: ${REASON}` }]);

      // Confirmed once: the payment does not ask again.
      expect((await call('get', '/:id', w.finance, id)).body).toMatchObject({ warnings: [], duplicateBills: [] });
      expect(await payRequest(w, id)).toMatchObject({ status: 200, body: { status: 'PAID' } });
    });
  });

  it.each([
    ['5,05 jt (1%) is stopped', 5.05, `${Y}-03-12`, true],
    ['5,06 jt passes', 5.06, `${Y}-03-12`, false],
    ['60 days later is stopped', 5, `${Y}-05-09`, true],
    ['61 days later passes', 5, `${Y}-05-10`, false],
  ])('%s', async (_label, amount, day, duplicate) => {
    await inWorld(async (tx, w) => {
      await billOf(tx, w, `${Y}-03-10`, 5 * JT);
      const id = await submitted(w, { amount: amount * JT, day });
      expect((await approve(w, id)).status).toBe(duplicate ? 409 : 200);
    });
  });

  it.each([
    ['3 days after the last of three months is stopped', `${Y}-03-31`, true],
    ['60 days after the last one is stopped', `${Y}-05-27`, true],
    ['61 days after the last one passes', `${Y}-05-28`, false],
  ])('a bill over several months: an invoice %s', async (_label, invoiceDay, duplicate) => {
    await inWorld(async (tx, w) => {
      await billOf(tx, w, invoiceDay, 5 * JT);
      const expenseAccountId = w.accounts.expense.id;
      const id = await draft(w, {
        lines: [['01-10', 1.5], ['02-10', 1.5], ['03-28', 2]].map(([day, jt]) => ({
          description: 'Jasa angkut', amount: Number(jt) * JT, expenseAccountId, expenseDate: `${Y}-${day}`,
        })),
      });
      expect((await submit(w, id)).body.warnings).toHaveLength(duplicate ? 1 : 0);
      expect((await approve(w, id)).status).toBe(duplicate ? 409 : 200);
    });
  });

  it('counts what is left of a partly paid invoice, not a paid one or one of another Supplier', async () => {
    await inWorld(async (tx, w) => {
      await billOf(tx, w, `${Y}-03-10`, 8 * JT);
      const rest = await submitted(w, { amount: 3 * JT });
      expect((await call('get', '/:id', w.finance, rest)).body.duplicateBills).toEqual([]);
      await pay(tx, w, { day: `${Y}-03-11`, amount: 5 * JT });
      expect(await approve(w, rest)).toMatchObject({ status: 409 });
      const other = await submitted(w, { amount: 3 * JT, partyId: w.supplierB.id });
      expect(await approve(w, other)).toMatchObject({ status: 200 });
      await pay(tx, w, { day: `${Y}-03-12`, amount: 3 * JT });
      expect(await approve(w, rest)).toMatchObject({ status: 200 });
    });
  });

  it('an invoice posted after the approval stops the payment until it is confirmed too', async () => {
    await inWorld(async (tx, w) => {
      const first = await billOf(tx, w, `${Y}-03-10`, 5 * JT);
      const id = await submitted(w);
      await approve(w, id, { duplicateReason: REASON, duplicateInvoices: [first] });
      const second = await billOf(tx, w, `${Y}-03-14`, 5 * JT);
      const refused = await payRequest(w, id, { duplicateReason: REASON, duplicateInvoices: [first] });
      expect(refused).toMatchObject({ status: 409, body: { code: 'VENDOR_BILL_DUPLICATE', error: expect.stringContaining(second) } });
      expect(refused.body.error).not.toContain(first);
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'APPROVED', journalEntryId: null });
      expect(await payRequest(w, id, { duplicateReason: 'Tagihan bulan lain', duplicateInvoices: [second] })).toMatchObject({ status: 200, body: { status: 'PAID' } });
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ duplicateAckInvoices: `${first}, ${second}`, duplicateAckReason: 'Tagihan bulan lain' });
    });
  });

  it('a request returned by the director and submitted again is confirmed again', async () => {
    await inWorld(async (tx, w) => {
      const invoice = await billOf(tx, w, `${Y}-03-10`, 5 * JT);
      const id = await submitted(w);
      await tx.approvalRule.create({ data: { documentType: 'PaymentRequest', minAmount: 0, requiredRole: w.finance.role, isActive: true } });
      expect(await approve(w, id, { duplicateReason: REASON, duplicateInvoices: [invoice] })).toMatchObject({ body: { status: 'PENDING_DIRECTOR' } });
      expect(await call('post', '/:id/return', w.finance, id, { reason: 'Nominal diperbaiki' })).toMatchObject({ body: { status: 'REVISION' } });
      expect(await submit(w, id)).toMatchObject({ body: { duplicateAckInvoices: null, duplicateAckReason: null, warnings: [expect.stringContaining(invoice)] } });
      expect(await approve(w, id)).toMatchObject({ status: 409 });
    });
  });
});

d('the vendor invoice number', () => {
  it('is required, with a Supplier, to submit a vendor payment; a draft may lack it', async () => {
    await inWorld(async (_tx, w) => {
      const id = await draft(w, { vendorInvoiceNo: ' ' });
      expect(await submit(w, id)).toMatchObject({ status: 400, body: { code: 'VENDOR_INVOICE_NO_REQUIRED' } });
      const employee = await draft(w, { payeeKind: 'EMPLOYEE', partyId: null });
      expect(await submit(w, employee)).toMatchObject({ status: 400, body: { code: 'VENDOR_PAYEE_REQUIRED' } });
      expect((await call('get', '/:id', w.requester, employee)).body.vendorInvoiceNo).toBeNull();
    });
  });

  it('is used once per Supplier, ignoring case, and is free again after a rejection or a cancellation', async () => {
    await inWorld(async (tx, w) => {
      const id = await submitted(w, { vendorInvoiceNo: 'INV_77/a' });
      const { number } = await tx.paymentRequest.findUniqueOrThrow({ where: { id } });
      const again = bodyOf(w, { vendorInvoiceNo: 'inv_77/A' });
      const used = { status: 400, body: { code: 'VENDOR_INVOICE_NO_USED', error: expect.stringContaining(number) } };
      expect(await call('post', '/', w.requester, undefined, again)).toMatchObject(used);
      const other = await draft(w, { vendorInvoiceNo: 'INV-77/a' });
      expect(await call('put', '/:id', w.requester, other, again)).toMatchObject(used);
      await draft(w, { vendorInvoiceNo: 'INV_77/a', partyId: w.supplierB.id });
      // Its own number stays available to the request.
      expect(await call('put', '/:id', w.requester, other, bodyOf(w, { vendorInvoiceNo: 'inv-77/A' }))).toMatchObject({ status: 200 });

      expect(await call('post', '/:id/reject', w.finance, id, { reason: 'Salah Supplier' })).toMatchObject({ body: { status: 'REJECTED' } });
      const second = await call('post', '/', w.requester, undefined, again);
      expect(second).toMatchObject({ status: 201, body: { vendorInvoiceNo: 'inv_77/A' } });
      expect(await call('post', '/:id/cancel', w.requester, second.body.id)).toMatchObject({ body: { status: 'CANCELLED' } });
      expect(await call('post', '/', w.requester, undefined, again)).toMatchObject({ status: 201 });
    });
  });

  it('two requests taking the same number at the same moment: one keeps it, the other is refused', async () => {
    const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
    const user = await prisma.user.create({ data: { username: `it-vb-${tag}`, fullName: 'IT-VB', email: `it-vb-${tag}@test.invalid`, passwordHash: '-', role: 'Viewer' } });
    const party = await prisma.party.create({ data: { name: `IT-VB ${tag}`, partyType: 'Supplier', isActive: true } });
    const type = await prisma.paymentRequestType.create({ data: { code: `ITVB-${tag}`, name: 'IT-VB', kind: 'VENDOR_PAYMENT' } });
    const actor: Actor = { id: user.id, role: user.role, isSuperAdmin: false, isFinance: false };
    const body = (vendorInvoiceNo: string | null): PaymentRequestInput => ({
      typeId: type.id, payeeKind: 'VENDOR', partyId: party.id, payeeName: 'IT-VB', purpose: 'Uji paralel', vendorInvoiceNo, lines: [{ description: 'Jasa', amount: JT, expenseDate: `${Y}-03-12` }],
    });
    let late: Promise<unknown> = Promise.resolve();
    try {
      const [first, second] = [await prisma.$transaction((tx) => createPaymentRequestInTx(tx, actor, body(null))), await prisma.$transaction((tx) => createPaymentRequestInTx(tx, actor, body(null)))];
      await prisma.$transaction(async (tx) => {
        await updatePaymentRequestInTx(tx, first!.id, actor, body('INV-1'));
        let pid = 0;
        late = prisma.$transaction(async (other) => {
          pid = (await other.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
          return updatePaymentRequestInTx(other, second!.id, actor, body('inv-1'));
        }, { timeout: 60_000 });
        late.catch(() => undefined);
        // The other one passed its own check and waits on the unique index until this transaction commits.
        await vi.waitFor(async () => {
          const [row] = await prisma.$queryRaw<{ blocked: boolean }[]>`SELECT cardinality(pg_blocking_pids(${pid}::int)) > 0 AS blocked`;
          expect(row!.blocked).toBe(true);
        }, { timeout: 20_000, interval: 50 });
      }, { timeout: 60_000 });
      await expect(late).rejects.toMatchObject({ code: 'VENDOR_INVOICE_NO_USED' });
    } finally {
      await late.catch(() => undefined);
      await prisma.paymentRequest.deleteMany({ where: { typeId: type.id } });
      await prisma.paymentRequestType.delete({ where: { id: type.id } });
      await prisma.party.delete({ where: { id: party.id } });
      await prisma.user.delete({ where: { id: user.id } });
    }
  }, 90_000);
});

it('the loose SQL pair repeats the folder block word for word', () => {
  const migrations = join(__dirname, '../../../prisma/migrations');
  const blockOf = (file: string) => {
    const text = readFileSync(join(migrations, file), 'utf8');
    return text.slice(text.indexOf('DO $payment_request_vendor_invoice$')).trim();
  };
  const name = '20261204690000_payment_request_vendor_invoice';
  expect(blockOf(`${name}/migration.sql`)).toMatch(/^DO \$payment_request_vendor_invoice\$[\s\S]+\$payment_request_vendor_invoice\$;$/);
  expect(blockOf(`${name}_loose.sql`)).toBe(blockOf(`${name}/migration.sql`));
});
