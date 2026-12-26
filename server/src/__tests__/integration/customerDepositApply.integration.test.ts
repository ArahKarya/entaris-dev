/**
 * Integration test: dated Customer deposit apply and its cancel through services/depositSettlement.ts
 * (plan step 8 PR-8.D1b, E4-R8 apply part and S-6 of E4-R7), called through the customer deposit routes.
 * - Acceptance E4-R8: a deposit of 1 Mar applied to an Invoice of 15 Mar, entered on 3 Apr with the
 *   date 31 Mar, posts its journal on 31 Mar through postJournal (DEPOSIT_OFFSET,
 *   DEPOSIT_APPLICATION:<id>: DR CUSTOMER_DEPOSIT / CR AR with the Customer), dates the application
 *   31 Mar and keeps the entry moment in created_at; 28 Feb is refused before the deposit, a day
 *   before the Invoice and a day after today too, writing nothing.
 * - Acceptance E4-R7 S-6: a 10 jt deposit with 4 jt refunded in cash cannot apply 10 jt; 6 jt passes.
 * - Lock order (step 8 §2.2): apply and cancel take the deposit Payment, then AR, then the Invoice.
 * - The cancel restores the Invoice outstanding through its helper, voids the journal and restores
 *   the Customer deposit counter; a second cancel and a cancel in a closed year are refused.
 * Every scenario runs in a rollback transaction on fixtures made here (paymentFlowFixture), fiscal
 * year 2334, and ends with assertArApClean.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { PERIOD_CLOSED } from '../../utils/periodGuard';
import { cancelTrail } from '../../utils/cancelClaim';
import {
  applyDepositInTx, cancelApplicationInTx,
  DEPOSIT_APPLY_BEFORE_DEPOSIT, DEPOSIT_APPLY_BEFORE_INVOICE, DEPOSIT_APPLY_FUTURE_DATE,
} from '../../services/depositSettlement';
import customerDepositsRouter from '../../routes/customerDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2334;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;
/** The day the user enters the applications (business time zone). */
const TODAY = day('04-03');
const NOW = `${TODAY}T10:00:00+07:00`;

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

/** Only the Date clock moves; timers stay real so the transaction timeout keeps working. */
function clockAt(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

interface Scene {
  w: PaymentFlowWorld;
  depositId: string;
  invoice: { id: string; invoiceNumber: string };
}

/**
 * Runs fn in a rollback transaction on a clock at 3 Apr: a Customer deposit of 1 Mar (`deposit`, 50 jt
 * by default) and an Invoice of 15 Mar (60 jt), both of Customer A. Ends with assertArApClean.
 */
async function inScene(fn: (tx: Tx, s: Scene) => Promise<void>, deposit = 50 * JT) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      clockAt(NOW);
      try {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const dp = await customerDeposit(tx, w, { day: day('03-01'), amount: deposit });
        const invoice = await salesInvoice(tx, w, { day: day('03-15'), amount: 60 * JT });
        await fn(tx, { w, depositId: dp.payment.id, invoice });
        await assertArApClean(tx, [w.customerA.id]);
      } finally {
        state.tx = null;
        vi.useRealTimers();
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

function apply(s: Scene, body: { amount: number; date?: string }) {
  return callRoute(customerDepositsRouter, 'post', '/apply', {
    userId: s.w.userId,
    body: { depositPaymentId: s.depositId, salesInvoiceId: s.invoice.id, amount: body.amount, date: body.date },
  });
}

async function cancelApply(tx: Tx, applicationId: string) {
  const user = await createCapUser(tx, ['doc.cancel']);
  return callRoute(customerDepositsRouter, 'post', '/apply/:id/cancel', {
    ...user, params: { id: applicationId }, body: { reason: 'Salah Invoice' },
  });
}

async function invoiceState(tx: Tx, id: string) {
  const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { outstanding: money(si.outstanding.toString()), status: si.status };
}

async function depositCounter(tx: Tx, partyId: string): Promise<string> {
  return money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).customerDepositBalance.toString());
}

/** Records the order of the row locks taken through $queryRaw (payments, accounts, sales_invoices). */
function recordLocks(tx: Tx): { recorded: Tx; events: string[] } {
  const events: string[] = [];
  const recorded = new Proxy(tx, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === '$queryRaw' && typeof value === 'function') {
        return (sql: unknown, ...rest: unknown[]) => {
          const text = Array.isArray(sql) ? sql.join('?') : String(sql);
          const table = /FROM (payments|accounts|sales_invoices)\b[\s\S]*FOR UPDATE/.exec(text)?.[1];
          if (table && events.at(-1) !== table) events.push(table);
          return value.call(target, sql, ...rest);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { recorded, events };
}

d('dated Customer deposit apply (E4-R8)', () => {
  it('entered on 3 Apr with the date 31 Mar: journal and application dated 31 Mar, created_at the entry moment', async () => {
    await inScene(async (tx, s) => {
      const res = await apply(s, { amount: 20 * JT, date: day('03-31') });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const app = await tx.customerDepositApplication.findUniqueOrThrow({
        where: { id: res.body.id }, include: { journalEntry: { include: { items: true } } },
      });
      expect(app.appliedAt.toISOString().slice(0, 10)).toBe(day('03-31'));
      expect(app.createdAt.toISOString()).toBe(new Date(NOW).toISOString());
      expect(money(app.appliedAmount.toString())).toBe('20000000.00');
      const je = app.journalEntry!;
      expect(je).toMatchObject({ status: 'Submitted', sourceType: 'DEPOSIT_OFFSET', sourceKey: `DEPOSIT_APPLICATION:${app.id}` });
      expect(je.date.toISOString().slice(0, 10)).toBe(day('03-31'));
      expect(je.fiscalYearId).toBe(s.w.fyId);
      const ar = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'AR' }, orderBy: { sortOrder: 'asc' } });
      const lines = je.items.map((i) => [i.accountId, i.partyId, money(i.debit.toString()), money(i.credit.toString())]);
      expect(lines).toEqual(expect.arrayContaining([
        [s.w.accounts.customerDeposit.id, s.w.customerA.id, '20000000.00', '0.00'],
        [ar.accountId, s.w.customerA.id, '0.00', '20000000.00'],
      ]));
      expect(lines).toHaveLength(2);
      const ledger = await tx.accountingLedgerEntry.findMany({ where: { referenceId: je.id } });
      expect(ledger.map((l) => l.date.toISOString().slice(0, 10))).toEqual([day('03-31'), day('03-31')]);

      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '40000000.00', status: 'PartiallyPaid' });
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('30000000.00');
    });
  });

  it('dates an application without a date on today', async () => {
    await inScene(async (tx, s) => {
      const res = await apply(s, { amount: 50 * JT });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const app = await tx.customerDepositApplication.findUniqueOrThrow({ where: { id: res.body.id }, include: { journalEntry: true } });
      expect(app.appliedAt.toISOString().slice(0, 10)).toBe(TODAY);
      expect(app.journalEntry!.date.toISOString().slice(0, 10)).toBe(TODAY);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '10000000.00', status: 'PartiallyPaid' });
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('0.00');
    });
  });

  it('refuses 28 Feb (before the deposit), a day before the Invoice and a day after today, writing nothing', async () => {
    await inScene(async (tx, s) => {
      const cases: Array<[string, string]> = [
        [day('02-28'), DEPOSIT_APPLY_BEFORE_DEPOSIT],
        [day('03-14'), DEPOSIT_APPLY_BEFORE_INVOICE],
        [day('04-04'), DEPOSIT_APPLY_FUTURE_DATE],
      ];
      for (const [date, code] of cases) {
        const res = await apply(s, { amount: 10 * JT, date });
        expect(res.status, date).toBe(400);
        expect(res.body.code, date).toBe(code);
      }
      expect((await apply(s, { amount: 10 * JT, date: `${YEAR}-02-30` })).status).toBe(400);
      expect(await tx.customerDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '60000000.00', status: 'Submitted' });
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('50000000.00');
    });
  });

  it('refuses a date in a closed fiscal year with PERIOD_CLOSED', async () => {
    await inScene(async (tx, s) => {
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: true, closedAt: new Date() } });
      const res = await apply(s, { amount: 10 * JT, date: day('03-31') });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: false, closedAt: null } });
      expect(await tx.customerDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '60000000.00', status: 'Submitted' });
    });
  });
});

d('refunded part of a Customer deposit (E4-R7 S-6)', () => {
  it('a 10 jt deposit with 4 jt refunded: applying 10 jt is refused, 6 jt passes', async () => {
    await inScene(async (tx, s) => {
      // A cash refund needs the payment module and deposit.refund (PR-8.D3a).
      const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
      const refund = await callRoute(customerDepositsRouter, 'post', '/:id/refund', {
        ...refunder, params: { id: s.depositId },
        body: { date: day('03-20'), cashAmount: 4 * JT, cashAccountId: s.w.accounts.cash.id },
      });
      expect(refund.status, JSON.stringify(refund.body)).toBe(200);
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('6000000.00');

      const tooMuch = await apply(s, { amount: 10 * JT, date: day('03-31') });
      expect(tooMuch.status).toBe(400);
      expect(tooMuch.body.error).toBe('Sisa uang muka hanya Rp 6000000.00. Tidak cukup.');
      expect(await tx.customerDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);

      const res = await apply(s, { amount: 6 * JT, date: day('03-31') });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '54000000.00', status: 'PartiallyPaid' });
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('0.00');

      const balance = await callRoute(customerDepositsRouter, 'get', '/balance/:partyId', {
        userId: s.w.userId, params: { partyId: s.w.customerA.id },
      });
      expect(balance.status).toBe(200);
      expect(balance.body).toMatchObject({ data: [], totalBalance: 0 });
    }, 10 * JT);
  });
});

d('Customer deposit apply and cancel lock order (step 8 §2.2)', () => {
  it('apply and cancel take the deposit Payment, then AR, then the Invoice', async () => {
    await inScene(async (tx, s) => {
      const applied = recordLocks(tx);
      const app = await applyDepositInTx(applied.recorded, {
        side: 'CUSTOMER', depositId: s.depositId, invoiceId: s.invoice.id, amount: 10 * JT, date: day('03-31'), userId: s.w.userId,
      });
      expect(applied.events.slice(0, 3)).toEqual(['payments', 'accounts', 'sales_invoices']);

      const cancelled = recordLocks(tx);
      await cancelApplicationInTx(cancelled.recorded, { side: 'CUSTOMER', applicationId: app.id, trail: cancelTrail(s.w.userId, 'uji') });
      expect(cancelled.events.slice(0, 3)).toEqual(['payments', 'accounts', 'sales_invoices']);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '60000000.00', status: 'Submitted' });
    });
  });
});

d('Customer deposit apply cancel', () => {
  it('restores the Invoice outstanding through the helper, voids the journal and restores the counter', async () => {
    await inScene(async (tx, s) => {
      const applied = await apply(s, { amount: 50 * JT, date: day('03-31') });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '10000000.00', status: 'PartiallyPaid' });

      const res = await cancelApply(tx, applied.body.id);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: applied.body.id, status: 'Cancelled' });
      const app = await tx.customerDepositApplication.findUniqueOrThrow({ where: { id: applied.body.id }, include: { journalEntry: true } });
      expect(app.isCancelled).toBe(true);
      expect(app.journalEntry).toMatchObject({ status: 'Cancelled', cancelReason: 'Salah Invoice' });
      expect(await tx.accountingLedgerEntry.count({ where: { referenceId: app.journalEntryId!, isCancelled: false } })).toBe(0);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '60000000.00', status: 'Submitted' });
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('50000000.00');

      const again = await cancelApply(tx, applied.body.id);
      expect(again.status).toBe(400);
      expect(again.body.error).toBe('Aplikasi sudah dibatalkan.');
    });
  });

  it('refuses the cancel when the application year is closed, leaving it active', async () => {
    await inScene(async (tx, s) => {
      const applied = await apply(s, { amount: 20 * JT, date: day('03-31') });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: true, closedAt: new Date() } });
      const res = await cancelApply(tx, applied.body.id);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: false, closedAt: null } });
      const app = await tx.customerDepositApplication.findUniqueOrThrow({ where: { id: applied.body.id } });
      expect(app.isCancelled).toBe(false);
      expect(await invoiceState(tx, s.invoice.id)).toEqual({ outstanding: '40000000.00', status: 'PartiallyPaid' });
      expect(await depositCounter(tx, s.w.customerA.id)).toBe('30000000.00');
    });
  });
});
