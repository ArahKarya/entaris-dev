/**
 * Integration test: payment cancel through the allocation helper, a silent remainder refused, and the
 * purchase invoice writers moved onto the status helper (PR-8.P3b, plan step 8 §2.2/§2.3/§2.4,
 * decision #12; services/paymentAllocation.ts).
 *
 * Fixture year 2333 (unique to this file). The rollback cases run in a transaction built by
 * __tests__/helpers/paymentFlowFixture.ts and end with assertArApClean.
 * - A Receive on 5 Oct with an invoice of 10 Oct and no allocations: 400 PAYMENT_OVERPAYMENT, nothing
 *   written; the same for a Pay. `overpayment: 'deposit'` without a remainder passes as a plain
 *   Receive (the deposit itself: paymentOverpaymentDeposit.integration.test.ts, PR-8.P4).
 * - Cancelling a Receive / a Pay gives the outstanding back (a purchase invoice whose outstanding is
 *   back at its grand total is Submitted again, not PartiallyPaid) and the opening it took; its rows
 *   stay, marked cancelled.
 * - A Pay cancel that would take a purchase invoice above its grand total (broken data) is refused
 *   with INVOICE_OUTSTANDING_RANGE; a vendor refund reopens its purchase invoice through the helper.
 * - Committed race (own rows, deleted after): a Receive and a cancel of another Receive of the same
 *   Customer, queued behind AR in either order, both pass, no 40P01.
 * - Committed race: a deposit refund that offsets receivables and the cancel of a Receive of the same
 *   Customer, both queued behind an invoice the Receive settles, pass with no 40P01 (the offset takes
 *   AR before the invoices, like the cancel).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, type Tx } from '../helpers/routeHarness';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { purgePayments } from '../helpers/paymentPurge';

const state = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  /** Set: route transactions run in this rollback transaction (savepoint per route). */
  tx: null as Tx | null,
  seq: 0,
}));

vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const tx = state.tx;
      if (tx) {
        if (key !== '$transaction') return (tx as unknown as Record<string, unknown>)[key];
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `pay_reverse_${++state.seq}`;
          await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
          try {
            const result = await fn(tx);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
            return result;
          } catch (e) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
            throw e;
          }
        };
      }
      const client = state.client;
      if (!client) throw new Error('no database client');
      return (client as unknown as Record<string, unknown>)[key];
    },
  }),
}));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPaymentInTx, type SubmitPaymentInput } from '../../services/paymentSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { setOpeningBalanceInTx } from '../../services/ledger/openingBalance';
import paymentsRouter from '../../routes/payments';
import customerDepositsRouter from '../../routes/customerDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      try {
        await fn(tx, await createPaymentFlowWorld(tx, Y));
      } finally {
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const Y = 2333;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

const siState = async (tx: Tx, id: string) => {
  const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { status: si.status, outstanding: si.outstanding.toNumber() };
};
const piState = async (tx: Tx, id: string) => {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return { status: pi.status, outstanding: pi.outstanding.toNumber() };
};
const rowsOf = async (tx: Tx, paymentId: string) =>
  (await tx.paymentAllocation.findMany({ where: { paymentId }, orderBy: { allocatedAmount: 'desc' } }))
    .map((r) => [r.invoiceType, r.allocatedAmount.toNumber(), r.isCancelled]);

const cancelPayment = (actor: { userId: string; role: string }, id: string) =>
  callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id }, body: { reason: 'IT2333' }, ...actor });

const paymentBody = (w: PaymentFlowWorld, o: Partial<SubmitPaymentInput> & Pick<SubmitPaymentInput, 'paymentType' | 'date' | 'amount'>) => ({
  partyId: o.paymentType === 'Pay' ? w.supplierA.id : w.customerA.id, accountId: w.accounts.cash.id, ...o,
});

const opening = (tx: Tx, w: PaymentFlowWorld, subledger: 'AR' | 'AP', partyId: string, amount: number) =>
  setOpeningBalanceInTx(tx, { target: { kind: 'PARTY', partyId, subledger }, amount: String(amount), userId: w.userId });

d('payment remainder refused (PR-8.P3b)', () => {
  it('a Receive on 5 Oct with only an invoice of 10 Oct and no allocations is 400 PAYMENT_OVERPAYMENT; the same for a Pay', async () => {
    await inRollback(async (tx, w) => {
      const inv = await salesInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const pi = await purchaseInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const before = await tx.payment.count({ where: { partyId: { in: [w.customerA.id, w.supplierA.id] } } });

      for (const paymentType of ['Receive', 'Pay'] as const) {
        const res = await callRoute(paymentsRouter, 'post', '/', { body: paymentBody(w, { paymentType, date: day('10-05'), amount: 5 * JT }), userId: w.userId });
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(res.body.code).toBe('PAYMENT_OVERPAYMENT');
        expect(res.body.error).toContain('5000000.00');
      }

      expect(await tx.payment.count({ where: { partyId: { in: [w.customerA.id, w.supplierA.id] } } })).toBe(before);
      expect(await siState(tx, inv.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await piState(tx, pi.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      await assertArApClean(tx, [w.customerA.id, w.supplierA.id]);
    });
  });

  it('a remainder after the chosen invoices and the opening is refused; without a remainder the deposit mode makes no deposit', async () => {
    await inRollback(async (tx, w) => {
      await opening(tx, w, 'AR', w.customerA.id, 1 * JT);
      const inv = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const chosen = [{ invoiceType: 'SalesInvoice', invoiceId: inv.id, amount: 5 * JT }];
      const base = paymentBody(w, { paymentType: 'Receive', date: day('10-05'), amount: 7 * JT, allocations: chosen });

      const rejected = await callRoute(paymentsRouter, 'post', '/', { body: { ...base, overpayment: 'reject' }, userId: w.userId });
      expect(rejected.status).toBe(400);
      expect(rejected.body.code).toBe('PAYMENT_OVERPAYMENT');
      expect(rejected.body.error).toContain('1000000.00');
      expect(await siState(tx, inv.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });

      // Invoice 5 jt + opening 1 jt take a 6 jt Receive whole: no remainder, the mode is not read.
      const exact = await callRoute(paymentsRouter, 'post', '/', { body: { ...base, amount: 6 * JT, overpayment: 'deposit' }, userId: w.userId });
      expect(exact.status, JSON.stringify(exact.body)).toBe(201);
      // The response tells the opening's share apart from a remainder, which is refused above.
      expect([exact.body.openingTakenAmount, exact.body.unallocatedAmount]).toEqual([1 * JT, 0]);
      expect(exact.body.depositCredit).toBeNull();
      expect(await rowsOf(tx, exact.body.id)).toEqual([['SalesInvoice', 5 * JT, false], ['OpeningReceivable', 1 * JT, false]]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });
});

d('payment cancel through the allocation helper (PR-8.P3b)', () => {
  it('cancelling a Receive gives back the invoice outstanding and the opening it took; its rows stay, marked cancelled', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      await opening(tx, w, 'AR', w.customerA.id, 2 * JT);
      const a = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const b = await salesInvoice(tx, w, { day: day('10-02'), amount: 4 * JT });
      const { payment } = await receive(tx, w, { day: day('10-05'), amount: 8 * JT + 1 * JT });
      expect(await siState(tx, a.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } })).openingReceivable.toNumber()).toBe(2 * JT);

      const partial = await receive(tx, w, { day: day('10-06'), amount: 1 * JT, partyId: w.customerA.id });
      expect(await rowsOf(tx, partial.payment.id)).toEqual([['OpeningReceivable', 1 * JT, false]]);

      const res = await cancelPayment(actor, payment.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await siState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await siState(tx, b.id)).toEqual({ status: 'Submitted', outstanding: 4 * JT });
      expect(await rowsOf(tx, payment.id)).toEqual([['SalesInvoice', 5 * JT, true], ['SalesInvoice', 4 * JT, true]]);
      // The 1 jt opening the second Receive took stays taken.
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } })).openingReceivable.toNumber()).toBe(1 * JT);

      const cancelledPartial = await cancelPayment(actor, partial.payment.id);
      expect(cancelledPartial.status).toBe(200);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } })).openingReceivable.toNumber()).toBe(2 * JT);
      expect(await rowsOf(tx, partial.payment.id)).toEqual([['OpeningReceivable', 1 * JT, true]]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('cancelling a Pay gives back the outstanding: Submitted again at the grand total, PartiallyPaid below it; the opening returns', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      await opening(tx, w, 'AP', w.supplierA.id, 1 * JT);
      const a = await purchaseInvoice(tx, w, { day: day('09-10'), amount: 5 * JT });
      const b = await purchaseInvoice(tx, w, { day: day('09-20'), amount: 4 * JT });
      const first = await pay(tx, w, { day: day('10-01'), amount: 2 * JT });
      const { payment } = await pay(tx, w, { day: day('10-05'), amount: 3 * JT + 4 * JT + 1 * JT });
      expect(await piState(tx, a.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await piState(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).openingPayable.toNumber()).toBe(0);

      const res = await cancelPayment(actor, payment.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await piState(tx, a.id)).toEqual({ status: 'PartiallyPaid', outstanding: 3 * JT });
      expect(await piState(tx, b.id)).toEqual({ status: 'Submitted', outstanding: 4 * JT });
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).openingPayable.toNumber()).toBe(1 * JT);
      expect(await rowsOf(tx, payment.id)).toEqual([
        ['PurchaseInvoice', 4 * JT, true], ['PurchaseInvoice', 3 * JT, true], ['OpeningPayable', 1 * JT, true],
      ]);

      expect((await cancelPayment(actor, first.payment.id)).status).toBe(200);
      expect(await piState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a Pay cancel that would take a purchase invoice above its grand total is refused; a vendor refund reopens through the helper', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const pi = await purchaseInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const { payment } = await pay(tx, w, { day: day('10-02'), amount: 5 * JT });

      const refund = await submitPaymentInTx(tx, {
        date: day('10-03'), partyId: w.supplierA.id, paymentType: 'VendorRefund', accountId: w.accounts.cash.id,
        amount: 2 * JT, refundSourcePaymentId: payment.id,
      }, w.userId);
      expect(await piState(tx, pi.id)).toEqual({ status: 'PartiallyPaid', outstanding: 2 * JT });
      expect(await rowsOf(tx, refund.payment.id)).toEqual([['PurchaseInvoice', -2 * JT, false]]);
      await assertArApClean(tx, [w.supplierA.id]);

      // Broken data: the invoice shows more outstanding than its payments leave.
      await tx.purchaseInvoice.update({ where: { id: pi.id }, data: { outstanding: 4 * JT } });
      // The refund goes first (PR-8.P5: a Pay with an active refund is not cancelled): 4 − 2 = 2 jt.
      expect((await cancelPayment(actor, refund.payment.id)).status).toBe(200);
      expect(await piState(tx, pi.id)).toEqual({ status: 'PartiallyPaid', outstanding: 2 * JT });
      const refused = await cancelPayment(actor, payment.id);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('INVOICE_OUTSTANDING_RANGE');
      const after = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(after.status).toBe('Submitted');
      expect(await rowsOf(tx, payment.id)).toEqual([['PurchaseInvoice', 5 * JT, false]]);
    });
  });
});

// ── Race (committed) ──

/** Starts `p` and reports whether it is still pending after `ms`; the racing request must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/**
 * Waits for every racing transaction before it reports the first failure: a cleanup that ran while
 * one was still open would miss the rows it commits after.
 */
async function settleAll<T extends readonly unknown[]>(ps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const out = await Promise.allSettled(ps);
  const failed = out.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return out.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Committed fixture, year 2333: a Customer with two 5 jt invoices (1 and 2 Oct) and a committed 5 jt
 * Receive (`settle`, 5 jt by default) that settles the first, on a cash account of its own, and a
 * user holding doc.cancel. Deletes its rows (deposit applications included) and restores the balances
 * of the shared accounts (AR, Customer deposit and the revenue accounts the invoices post to) at
 * cleanup.
 */
async function committedSetup(settle = 5 * JT) {
  const db = prisma as unknown as Tx;
  const shared = await Promise.all((['AR', 'SALES', 'SERVICE_REVENUE', 'CUSTOMER_DEPOSIT'] as const).map((r) => systemAccounts.getAccount(r)));
  const balances = await prisma.account.findMany({ where: { id: { in: shared.map((a) => a.id) } }, select: { id: true, balance: true } });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const fy = await createFiscalYear(db, { year: Y });
  const cashGroup = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cashGroup) throw new Error('No cash account (1.1.x) configured.');
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const customer = await prisma.party.create({ data: { name: `IT-PY3B Customer ${t}`, partyType: 'Customer', isActive: true } });
  const cashBalance = (await prisma.account.findUniqueOrThrow({ where: { id: cashGroup.id } })).balance;
  const canceller = await createCapUser(db, ['doc.cancel']);

  const cleanup = async () => {
    const partyId = customer.id;
    const journalWhere = { OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId } } }] };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    await prisma.customerDepositApplication.deleteMany({ where: { depositPayment: { partyId } } });
    await purgePayments(prisma, { partyId });
    await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: { partyId } } });
    await prisma.salesInvoice.deleteMany({ where: { partyId } });
    await prisma.accountingLedgerEntry.deleteMany({ where: { OR: [{ fiscalYearId: fy.id }, { partyId }, { referenceId: { in: journalIds } }] } });
    await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.party.delete({ where: { id: partyId } });
    for (const b of balances) await prisma.account.update({ where: { id: b.id }, data: { balance: b.balance } });
    await prisma.account.update({ where: { id: cashGroup.id }, data: { balance: cashBalance } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    await prisma.user.delete({ where: { id: canceller.userId } });
    await prisma.role.delete({ where: { key: canceller.role } });
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };

  try {
    // The database may map COGS to a group account, which the invoice submit refuses even for a
    // service line: map a leaf for this one transaction only and put the old mapping back before it
    // commits (lib/prisma follows the transaction meanwhile, so the role cache reads it too).
    const [first, second] = await prisma.$transaction(async (tx) => {
      state.tx = tx as Tx;
      systemAccounts.invalidateCache();
      try {
        const before = await tx.systemAccountMapping.findMany({ where: { role: 'COGS' } });
        const leaf = await tx.account.create({
          data: { name: `IT-PY3B COGS ${t}`, accountNumber: `IT-PY3B-COGS-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
        });
        await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
        await tx.systemAccountMapping.create({ data: { role: 'COGS', accountId: leaf.id } });
        systemAccounts.invalidateCache();
        const invoice = (md: string) => submitSalesInvoiceInTx(tx as Tx, {
          date: day(md), partyId: customer.id, items: [{ itemName: 'IT-PY3B jasa', itemType: 'service', quantity: 1, rate: 5 * JT }],
        }, user.id);
        const out = [await invoice('10-01'), await invoice('10-02')] as const;
        await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
        for (const m of before) {
          await tx.systemAccountMapping.create({ data: { id: m.id, role: m.role, accountId: m.accountId, sortOrder: m.sortOrder, createdAt: m.createdAt } });
        }
        await tx.account.delete({ where: { id: leaf.id } });
        return out;
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
    }, { timeout: 30000 });
    const receiveBody = { date: day('10-05'), partyId: customer.id, paymentType: 'Receive' as const, accountId: cashGroup.id, amount: 5 * JT };
    const settled = await prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, { ...receiveBody, amount: settle }, user.id), { timeout: 30000 });
    return { db, customer, user, canceller, cashGroup, first, second, receiveBody, settled: settled.payment, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

type Committed = Awaited<ReturnType<typeof committedSetup>>;

/** Both invoices together: 5 jt outstanding, the cancelled Receive's row marked, the new one 5 jt. */
async function expectSettledOnce(f: Committed, cancelStatus: number, receiveId: string) {
  expect(cancelStatus).toBe(200);
  const invoices = await prisma.salesInvoice.findMany({ where: { id: { in: [f.first.id, f.second.id] } } });
  const total = invoices.reduce((s, i) => s.plus(new Decimal(i.outstanding.toString())), new Decimal(0));
  expect(total.toNumber()).toBe(5 * JT);
  const cancelledRows = await prisma.paymentAllocation.findMany({ where: { paymentId: f.settled.id } });
  expect(cancelledRows.map((r) => [r.invoiceId, r.isCancelled])).toEqual([[f.first.id, true]]);
  const rows = await prisma.paymentAllocation.findMany({ where: { paymentId: receiveId, isCancelled: false } });
  expect(rows.reduce((s, r) => s + r.allocatedAmount.toNumber(), 0)).toBe(5 * JT);
  await assertArApClean(f.db, [f.customer.id]);
}

d('payment cancel lock order (committed race, PR-8.P3b)', () => {
  it('a Receive holding AR and its invoices: the cancel of another Receive of the Customer waits, then passes, no 40P01', async () => {
    const f = await committedSetup();
    try {
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let reachedNow!: () => void;
      const reached = new Promise<void>((r) => { reachedNow = r; });
      const receiving = prisma.$transaction(async (tx) => {
        const out = await submitPaymentInTx(tx as Tx, f.receiveBody, f.user.id);
        reachedNow();
        await held;
        return out;
      }, { timeout: 30000 });
      await reached;
      const cancel = callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: f.settled.id }, body: { reason: 'IT2333' }, ...f.canceller });
      const waited = await stillPending(cancel);
      release();
      const [r, c] = await settleAll([receiving, cancel] as const);
      expect(waited).toBe(true);
      expect(await prisma.salesInvoice.findUniqueOrThrow({ where: { id: f.second.id } }).then((i) => i.status)).toBe('Paid');
      await expectSettledOnce(f, c.status, r.payment.id);
    } finally {
      await f.cleanup();
    }
  });

  it('a cancel and a Receive of the same Customer queued behind AR both pass, no 40P01', async () => {
    const f = await committedSetup();
    try {
      const ar = await systemAccounts.getAccount('AR');
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let lockedNow!: () => void;
      const locked = new Promise<void>((r) => { lockedNow = r; });
      const gate = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${ar.id} FOR UPDATE`;
        lockedNow();
        await held;
      }, { timeout: 30000 });
      await locked;

      // The cancel claims its payment and queues on AR before it reopens the invoice; a cancel that
      // reopened the invoice first would hold it while the Receive, holding AR, waits for it.
      const cancel = callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: f.settled.id }, body: { reason: 'IT2333' }, ...f.canceller });
      const cancelWaited = await stillPending(cancel);
      const receiving = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, f.receiveBody, f.user.id), { timeout: 30000 });
      const receiveWaited = await stillPending(receiving);
      release();
      const [, c, r] = await settleAll([gate, cancel, receiving] as const);
      expect([cancelWaited, receiveWaited]).toEqual([true, true]);
      await expectSettledOnce(f, c.status, r.payment.id);
    } finally {
      await f.cleanup();
    }
  });

  it('a deposit offset queued on an invoice and the cancel of a Receive that settles it both pass, no 40P01', async () => {
    // 4 jt on the 1 Oct invoice: 1 jt left, so the offset's FIFO covers it as well as the 2 Oct one.
    const f = await committedSetup(4 * JT);
    // The offset is dated (PR-8.D2) and may not be after today: Date sits at the end of the fixture
    // year; timers stay real for the lock gate.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${day('12-28')}T10:00:00+07:00`));
    try {
      const admin = { userId: f.user.id, role: 'Admin' };
      const deposit = await prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, {
        date: day('10-03'), partyId: f.customer.id, paymentType: 'CustomerDeposit', accountId: f.cashGroup.id, amount: 5 * JT,
      }, f.user.id), { timeout: 30000 });
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let lockedNow!: () => void;
      const locked = new Promise<void>((r) => { lockedNow = r; });
      const gate = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sales_invoices WHERE id = ${f.first.id} FOR UPDATE`;
        lockedNow();
        await held;
      }, { timeout: 30000 });
      await locked;

      // The offset queues first. Had it locked the open invoices before AR, it would get the 1 Oct
      // invoice at release and then wait for AR, held by the cancel that waits for that invoice.
      const offset = callRoute(customerDepositsRouter, 'post', '/:id/refund', {
        params: { id: deposit.payment.id }, body: { date: day('10-06'), offsetAmount: 2 * JT, cashAmount: 0 }, ...admin,
      });
      const offsetWaited = await stillPending(offset);
      const cancel = callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: f.settled.id }, body: { reason: 'IT2333' }, ...f.canceller });
      const cancelWaited = await stillPending(cancel);
      release();
      const [, o, c] = await settleAll([gate, offset, cancel] as const);
      expect([offsetWaited, cancelWaited]).toEqual([true, true]);
      expect([o.status, c.status]).toEqual([200, 200]);
      // Offset first (1 jt + 1 jt), then the cancel gives the 1 Oct invoice its 4 jt back.
      const out = async (id: string) => (await prisma.salesInvoice.findUniqueOrThrow({ where: { id } })).outstanding.toNumber();
      expect([await out(f.first.id), await out(f.second.id)]).toEqual([4 * JT, 4 * JT]);
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      vi.useRealTimers();
      await f.cleanup();
    }
  });
});
