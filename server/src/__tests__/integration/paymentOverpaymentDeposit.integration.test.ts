/**
 * Integration test: the overpaid rest of a Receive / Pay made a deposit on request (PR-8.P4, plan step
 * 8 §2.4, decision #12; services/paymentSubmit.ts, services/paymentAllocation.ts
 * planOverpaymentDepositInTx, services/depositCredit.ts).
 *
 * Fixture year 2308 (unique to this file). Every case runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts and ends with assertArApClean.
 * - E4-R10: outstanding 8 jt, Receive 10 jt with `overpayment: 'deposit'`: CR AR 8 jt and CR Uang Muka
 *   Customer 2 jt in the same journal, a Customer deposit of 2 jt (second PAY number, no journal of its
 *   own, source = the Receive) appears.
 * - E5-R5: a PI of 10 jt paid 12 jt in deposit mode: a Supplier deposit of 2 jt, the AP of the Supplier
 *   in the GL is 0; the 7.9e check (checkVendorDepositVsPayments) and findCustomerDepositDiffs are clean.
 * - No mode: 400 PAYMENT_OVERPAYMENT. The opening takes its part before the deposit.
 * - Cancelling the source while its deposit is applied: 400; after the application is cancelled the
 *   source cancel releases the deposit. A refunded deposit blocks the cancel of its Pay too.
 * - Cancelling the deposit from the deposit menu: 400 DEPOSIT_FROM_PAYMENT on both sides.
 * - Cash & bank ledger: the Receive of 10 jt with a 2 jt deposit adds 10 jt in, not 12 jt; a sales
 *   return credit is not money in. The daily report (GET /reports/daily) counts the same: the
 *   Receive's and the Pay's deposit credits are neither in nor out.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import {
  assertArApClean, createPaymentFlowWorld, purchaseInvoice, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { setOpeningBalanceInTx } from '../../services/ledger/openingBalance';
import { createDepositCreditInTx } from '../../services/depositCredit';
import { listCashLedger, summarizeCashLedgerQuery } from '../../services/paymentList';
import { checkVendorDepositVsPayments } from '../../routes/health/purchaseChecks';
import { findCustomerDepositDiffs } from '../../services/ledger/arSubledgerCheck';
import paymentsRouter from '../../routes/payments';
import customerDepositsRouter from '../../routes/customerDeposits';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import operationalRouter from '../../routes/reports/operational';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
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

const Y = 2308;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

/** Runs fn with Date at the end of the fixture year: dated applies and refunds may not be after today. */
async function atFixtureClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day('12-28')}T10:00:00+07:00`));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

type Side = 'Receive' | 'Pay';

const record = (w: PaymentFlowWorld, paymentType: Side, date: string, amount: number, extra: Record<string, unknown> = {}) =>
  callRoute(paymentsRouter, 'post', '/', {
    body: {
      paymentType, date, amount, accountId: w.accounts.cash.id,
      partyId: paymentType === 'Pay' ? w.supplierA.id : w.customerA.id, ...extra,
    },
    userId: w.userId,
  });

const cancelPayment = (actor: { userId: string; role: string }, id: string) =>
  callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id }, body: { reason: 'IT2308' }, ...actor });

/** The journal of a payment as [account id, party id, debit, credit] rows, by debit then credit. */
async function journalLines(tx: Tx, paymentId: string) {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const items = await tx.journalItem.findMany({ where: { journalEntryId: payment.journalEntryId! } });
  return items
    .map((i) => [i.accountId, i.partyId, i.debit.toNumber(), i.credit.toNumber()] as const)
    .sort((a, b) => b[2] - a[2] || b[3] - a[3]);
}

/** The party's balance on the given accounts in the active ledger (debit − credit). */
async function glBalance(tx: Tx, partyId: string, accountId: string) {
  const agg = await tx.accountingLedgerEntry.aggregate({
    where: { partyId, accountId, isCancelled: false },
    _sum: { debit: true, credit: true },
  });
  return (agg._sum.debit?.toNumber() ?? 0) - (agg._sum.credit?.toNumber() ?? 0);
}

const creditOf = (tx: Tx, sourcePaymentId: string) =>
  tx.payment.findFirstOrThrow({ where: { sourcePaymentId, paymentType: { in: ['CustomerDeposit', 'VendorDeposit'] } } });

d('overpayment made a deposit (PR-8.P4)', () => {
  it('E4-R10: outstanding 8 jt, Receive 10 jt in deposit mode posts CR AR 8 jt / CR Uang Muka 2 jt and a 2 jt Customer deposit appears', async () => {
    await inRollback(async (tx, w) => {
      const inv = await salesInvoice(tx, w, { day: day('03-01'), amount: 8 * JT });
      const ar = await systemAccounts.getAccount('AR');

      const res = await record(w, 'Receive', day('03-05'), 10 * JT, { overpayment: 'deposit' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.depositCredit).toMatchObject({ amount: 2 * JT });
      expect(res.body.depositCredit.paymentNumber).not.toBe(res.body.paymentNumber);
      expect(res.body.unallocatedAmount).toBe(0);

      expect(await journalLines(tx, res.body.id)).toEqual([
        [w.accounts.cash.id, null, 10 * JT, 0],
        [ar.id, w.customerA.id, 0, 8 * JT],
        [w.accounts.customerDeposit.id, w.customerA.id, 0, 2 * JT],
      ]);
      const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } });
      expect([si.status, si.outstanding.toNumber()]).toEqual(['Paid', 0]);

      const credit = await creditOf(tx, res.body.id);
      expect(credit).toMatchObject({
        id: res.body.depositCredit.id, paymentType: 'CustomerDeposit', status: 'Submitted', partyId: w.customerA.id,
        accountId: w.accounts.customerDeposit.id, journalEntryId: null, referenceNo: res.body.paymentNumber,
      });
      expect(credit.amount.toNumber()).toBe(2 * JT);
      const party = await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } });
      expect(party.customerDepositBalance.toNumber()).toBe(2 * JT);

      const balance = await callRoute(customerDepositsRouter, 'get', '/balance/:partyId', { params: { partyId: w.customerA.id } });
      expect(balance.status).toBe(200);
      expect(JSON.stringify(balance.body)).toContain(credit.id);

      expect(await findCustomerDepositDiffs(tx, { partyIds: [w.customerA.id] })).toEqual([]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('E5-R5: a PI of 10 jt paid 12 jt in deposit mode leaves a 2 jt Supplier deposit and the Supplier AP at 0', async () => {
    await inRollback(async (tx, w) => {
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const ap = await systemAccounts.getAccount('AP');

      const res = await record(w, 'Pay', day('03-05'), 12 * JT, { overpayment: 'deposit' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await journalLines(tx, res.body.id)).toEqual([
        [ap.id, w.supplierA.id, 10 * JT, 0],
        [w.accounts.vendorDeposit.id, w.supplierA.id, 2 * JT, 0],
        [w.accounts.cash.id, w.supplierA.id, 0, 12 * JT],
      ]);
      const credit = await creditOf(tx, res.body.id);
      expect(credit).toMatchObject({ paymentType: 'VendorDeposit', status: 'Submitted', journalEntryId: null });
      expect(credit.amount.toNumber()).toBe(2 * JT);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(2 * JT);
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).outstanding.toNumber()).toBe(0);
      // AP of the Supplier in the GL: PI CR 10 jt, Pay DR 10 jt.
      expect(await glBalance(tx, w.supplierA.id, ap.id)).toBe(0);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(2 * JT);

      expect(await checkVendorDepositVsPayments({ partyIds: [w.supplierA.id] })).toMatchObject({ status: 'ok', count: 0 });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('without a mode the rest is 400 PAYMENT_OVERPAYMENT; in deposit mode the opening takes its part first', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('03-01'), amount: 8 * JT });
      const before = await tx.payment.count({ where: { partyId: w.customerA.id } });
      for (const extra of [{}, { overpayment: 'reject' }]) {
        const res = await record(w, 'Receive', day('03-05'), 10 * JT, extra);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('PAYMENT_OVERPAYMENT');
        expect(res.body.error).toContain('2000000.00');
      }
      expect(await tx.payment.count({ where: { partyId: w.customerA.id } })).toBe(before);

      // Supplier: opening 1 jt, PI 10 jt, Pay 12 jt: the opening takes 1 jt, 1 jt becomes the deposit.
      await setOpeningBalanceInTx(tx, { target: { kind: 'PARTY', partyId: w.supplierA.id, subledger: 'AP' }, amount: String(1 * JT), userId: w.userId });
      await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const pay = await record(w, 'Pay', day('03-05'), 12 * JT, { overpayment: 'deposit' });
      expect(pay.status, JSON.stringify(pay.body)).toBe(201);
      expect([pay.body.openingTakenAmount, pay.body.depositCredit.amount]).toEqual([1 * JT, 1 * JT]);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).openingPayable.toNumber()).toBe(0);
      await assertArApClean(tx, [w.customerA.id, w.supplierA.id]);
    });
  });

  it('cancelling the Receive while its deposit is applied is 400; after the application is cancelled the cancel releases the deposit', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      await salesInvoice(tx, w, { day: day('03-01'), amount: 8 * JT });
      const res = await record(w, 'Receive', day('03-05'), 10 * JT, { overpayment: 'deposit' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const creditId = res.body.depositCredit.id as string;
      const later = await salesInvoice(tx, w, { day: day('03-10'), amount: 5 * JT });

      // The apply is dated (PR-8.D1b) and may not be after today: the clock sits at the end of the fixture year.
      const applied = await atFixtureClock(() => callRoute(customerDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: creditId, salesInvoiceId: later.id, amount: 2 * JT, date: day('03-10') }, userId: w.userId,
      }));
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      await assertArApClean(tx, [w.customerA.id]);

      const refused = await cancelPayment(actor, res.body.id);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('CUSTOMER_CREDIT_APPLIED');
      expect((await tx.payment.findUniqueOrThrow({ where: { id: res.body.id } })).status).toBe('Submitted');

      const applicationId = (await tx.customerDepositApplication.findFirstOrThrow({ where: { depositPaymentId: creditId } })).id;
      const unapplied = await callRoute(customerDepositsRouter, 'post', '/apply/:id/cancel', { params: { id: applicationId }, body: { reason: 'IT2308' }, ...actor });
      expect(unapplied.status, JSON.stringify(unapplied.body)).toBe(200);

      const cancelled = await cancelPayment(actor, res.body.id);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect([credit.status, credit.cancelledById]).toEqual(['Cancelled', actor.userId]);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } })).customerDepositBalance.toNumber()).toBe(0);
      expect(await glBalance(tx, w.customerA.id, w.accounts.customerDeposit.id)).toBe(0);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a refunded deposit blocks the cancel of its Pay', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const res = await record(w, 'Pay', day('03-05'), 12 * JT, { overpayment: 'deposit' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      // The cash refund passes a permission gate and a fresh database has no built-in roles (rbacFixture.ts).
      const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
      // A refund may not be dated after today (owner decision #21): the clock sits at the end of the fixture year.
      const refunded = await atFixtureClock(() => callRoute(vendorDepositsRouter, 'post', '/:id/refund', {
        params: { id: res.body.depositCredit.id },
        body: { date: day('03-06'), cashAmount: 1 * JT, cashAccountId: w.accounts.cash.id }, ...refunder,
      }));
      expect(refunded.status, JSON.stringify(refunded.body)).toBeLessThan(300);

      const refused = await cancelPayment(actor, res.body.id);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('VENDOR_CREDIT_REFUNDED');
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('the deposit menus refuse to cancel such a deposit: 400 DEPOSIT_FROM_PAYMENT', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      await salesInvoice(tx, w, { day: day('03-01'), amount: 8 * JT });
      await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const receive = await record(w, 'Receive', day('03-05'), 10 * JT, { overpayment: 'deposit' });
      const pay = await record(w, 'Pay', day('03-05'), 12 * JT, { overpayment: 'deposit' });
      expect([receive.status, pay.status]).toEqual([201, 201]);

      for (const [router, id] of [[customerDepositsRouter, receive.body.depositCredit.id], [vendorDepositsRouter, pay.body.depositCredit.id]] as const) {
        const res = await callRoute(router, 'patch', '/:id/cancel', { params: { id }, body: { reason: 'IT2308' }, ...actor });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('DEPOSIT_FROM_PAYMENT');
        expect((await tx.payment.findUniqueOrThrow({ where: { id } })).status).toBe('Submitted');
      }
      await assertArApClean(tx, [w.customerA.id, w.supplierA.id]);
    });
  });

  it('cash & bank ledger: the Receive of 10 jt with a 2 jt deposit is 10 jt in, and a sales return credit is not money in', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('03-01'), amount: 8 * JT });
      const res = await record(w, 'Receive', day('03-05'), 10 * JT, { overpayment: 'deposit' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await assertArApClean(tx, [w.customerA.id]);
      // A Customer credit on the deposit account, as a sales return makes it; created bare (without the
      // return and its journal), so the GL checks ran above.
      await createDepositCreditInTx(tx, {
        side: 'CUSTOMER', source: { kind: 'SalesReturn' }, partyId: w.customerA.id, amount: 3 * JT,
        date: new Date(`${day('03-06')}T03:00:00Z`), fiscalYearId: w.fyId, referenceNo: 'RN-IT2308', notes: 'IT2308', userId: w.userId,
      });

      const filter = { partyId: w.customerA.id };
      expect(await summarizeCashLedgerQuery(tx, filter)).toMatchObject({ count: 1, inCount: 1, inTotal: 10 * JT, outTotal: 0 });
      const { rows, total } = await listCashLedger(tx, filter, { field: 'date', dir: 'asc' }, { skip: 0, take: 10 });
      expect(total).toBe(1);
      expect(rows.map((r) => [r.number, r.direction, r.amount])).toEqual([[res.body.paymentNumber, 'in', 10 * JT]]);
    });
  });

  it('daily report: a Receive of 10 jt and a Pay of 12 jt, each with a 2 jt deposit credit, are 10 jt in and 12 jt out', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('03-01'), amount: 8 * JT });
      await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const receive = await record(w, 'Receive', day('03-05'), 10 * JT, { overpayment: 'deposit' });
      const pay = await record(w, 'Pay', day('03-05'), 12 * JT, { overpayment: 'deposit' });
      expect([receive.status, pay.status]).toEqual([201, 201]);

      const daily = await callRoute(operationalRouter, 'get', '/daily', { query: { date: day('03-05') }, userId: w.userId, role: 'Admin' });
      expect(daily.status, JSON.stringify(daily.body)).toBe(200);
      const { finance } = daily.body;
      expect(finance.paymentsIn.map((p: { paymentNumber: string; amount: number }) => [p.paymentNumber, p.amount])).toEqual([[receive.body.paymentNumber, 10 * JT]]);
      expect(finance.paymentsOut.map((p: { paymentNumber: string; amount: number }) => [p.paymentNumber, p.amount])).toEqual([[pay.body.paymentNumber, 12 * JT]]);
      expect(finance.summary).toMatchObject({ totalIn: 10 * JT, totalOut: 12 * JT, netCashFlow: -2 * JT });
    });
  });
});
