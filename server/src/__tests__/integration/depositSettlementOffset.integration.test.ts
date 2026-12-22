/**
 * Integration test: the dated, targeted deposit offset through services/depositSettlement.ts
 * (offsetDepositInTx, plan step 8 PR-8.D2), called through POST /vendor-deposits/:id/refund and
 * POST /customer-deposits/:id/refund.
 * - Acceptance E5-R7: an offset of 50 jt on 28 Feb to PI-B settles PI-B in full and leaves PI-A at
 *   30 jt; a FIFO offset on 15 Mar leaves out a PI dated 20 Mar even when it falls due first; an
 *   offset dated before the deposit is refused.
 * - Acceptance E4-R8: an offset to [INV-B] settles INV-B although INV-A is older.
 * - FIFO goes by due date, then number; every application and its journal (postJournal,
 *   DEPOSIT_OFFSET, DEPOSIT_APPLICATION:<id>) carry the offset date; chosen invoices that do not add
 *   up, repeat, owe less, belong to another party or postdate the offset are refused with a code and
 *   nothing is written; a closed year is PERIOD_CLOSED; the cash refund still runs beside an offset.
 * - Race (committed fixtures, deleted again): a FIFO Supplier offset against a Pay to the same PIs,
 *   either first. Both lock the Supplier's open PIs in id order before they read them, so the
 *   second one waits and settles from the outstanding the first one left, never from a stale read.
 * The rollback scenarios run on fixtures made here (paymentFlowFixture) and end with assertArApClean.
 * Fiscal year 2322 (plan step 8 §6.3).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient, type SystemAccountMapping } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { purgePayments } from '../helpers/paymentPurge';
import { createPurchaseLineAccount, piServiceLine } from '../helpers/purchaseFlowFixture';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, purchaseInvoice, salesInvoice, vendorDeposit,
  type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({
  /** Set: the rollback transaction every app call goes to (txPrismaProxy). */
  tx: null as Tx | null,
  /** Set: the client of the committed race; its transactions run with the pause hook. */
  client: null as PrismaClient | null,
  /** Set: the next raw query matching `pattern` (a row lock) runs `hook` right after it. */
  pause: null as null | { pattern: RegExp; hook: () => Promise<void> },
}));

vi.mock('../../lib/prisma', async () => {
  const { txPrismaProxy: rollbackProxy } = await import('../helpers/routeHarness');
  const rollback = rollbackProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        if (state.tx) return (rollback as unknown as Record<string, unknown>)[key];
        const client = state.client;
        if (!client) throw new Error('depositSettlementOffset test: no client');
        if (key === '$transaction') {
          return (fn: (t: Tx) => Promise<unknown>, opts?: { timeout?: number }) =>
            client.$transaction((t) => fn(withPause(t as Tx)), opts);
        }
        const value = (client as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
      },
    }),
  };
});
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

function withPause(tx: Tx): Tx {
  return new Proxy(tx, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === '$queryRaw' && typeof value === 'function') {
        return async (sql: unknown, ...rest: unknown[]) => {
          const result = await value.call(target, sql, ...rest);
          const text = Array.isArray(sql) ? sql.join('?') : String(sql);
          const pause = state.pause;
          if (pause && pause.pattern.test(text)) {
            state.pause = null;
            await pause.hook();
          }
          return result;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { PERIOD_CLOSED } from '../../utils/periodGuard';
import {
  DEPOSIT_APPLY_BEFORE_DEPOSIT, DEPOSIT_APPLY_BEFORE_INVOICE, DEPOSIT_APPLY_FUTURE_DATE,
  DEPOSIT_OFFSET_ALLOCATION_INVALID, DEPOSIT_OFFSET_ALLOCATION_SUM, DEPOSIT_OFFSET_EXCEEDS_REMAINING,
  DEPOSIT_OFFSET_SHORT,
} from '../../services/depositSettlement';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import customerDepositsRouter from '../../routes/customerDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2322;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;
/** The day the user enters the offsets (business time zone). */
const TODAY = day('04-03');

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  state.client = null;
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

interface Doc { id: string; invoiceNumber: string }

/** Runs fn in a rollback transaction on a clock at 3 Apr on a fresh payment-flow world, then checks AR/AP. */
async function inWorld(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      clockAt(`${TODAY}T10:00:00+07:00`);
      try {
        const w = await createPaymentFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertArApClean(tx, [w.supplierA.id, w.supplierB.id, w.customerA.id]);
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

interface OffsetBody {
  date: string;
  offsetAmount: number;
  cashAmount?: number;
  cashAccountId?: string;
  allocations?: Array<{ invoiceId: string; amount: number }>;
}

const offsetVendor = (w: PaymentFlowWorld, depositId: string, body: OffsetBody) =>
  callRoute(vendorDepositsRouter, 'post', '/:id/refund', { userId: w.userId, params: { id: depositId }, body });

const offsetCustomer = (w: PaymentFlowWorld, depositId: string, body: OffsetBody) =>
  callRoute(customerDepositsRouter, 'post', '/:id/refund', { userId: w.userId, params: { id: depositId }, body });

async function piState(tx: Tx, id: string) {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return { outstanding: money(pi.outstanding.toString()), status: pi.status };
}

async function siState(tx: Tx, id: string) {
  const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { outstanding: money(si.outstanding.toString()), status: si.status };
}

const vendorCounter = async (tx: Tx, partyId: string) =>
  money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).depositBalance.toString());

const customerCounter = async (tx: Tx, partyId: string) =>
  money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).customerDepositBalance.toString());

interface SupplierScene {
  depositId: string;
  piA: Doc;
  piB: Doc;
  piC: Doc;
}

/**
 * Supplier A: a 50 jt deposit of 1 Feb; PI-A 30 jt of 10 Feb, PI-B 50 jt of 20 Feb, and PI-C 40 jt
 * of 20 Mar that falls due on 1 Mar (before both), so only its date keeps it out of an earlier offset.
 */
async function supplierScene(tx: Tx, w: PaymentFlowWorld): Promise<SupplierScene> {
  const deposit = await vendorDeposit(tx, w, { day: day('02-01'), amount: 50 * JT });
  const piA = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 30 * JT });
  const piB = await purchaseInvoice(tx, w, { day: day('02-20'), amount: 50 * JT });
  const piC = await purchaseInvoice(tx, w, { day: day('03-20'), amount: 40 * JT });
  await tx.purchaseInvoice.update({ where: { id: piC.id }, data: { dueDate: new Date(`${day('03-01')}T00:00:00.000Z`) } });
  return { depositId: deposit.payment.id, piA, piB, piC };
}

d('dated, targeted Supplier deposit offset (E5-R7)', () => {
  it('offsets 50 jt on 28 Feb to PI-B: PI-B paid, PI-A stays 30 jt, application and journal dated 28 Feb', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const res = await offsetVendor(w, s.depositId, {
        date: day('02-28'), offsetAmount: 50 * JT, allocations: [{ invoiceId: s.piB.id, amount: 50 * JT }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.applications).toHaveLength(1);

      expect(await piState(tx, s.piB.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
      expect(await piState(tx, s.piC.id)).toEqual({ outstanding: '40000000.00', status: 'Submitted' });
      expect(await vendorCounter(tx, w.supplierA.id)).toBe('0.00');

      const app = await tx.vendorDepositApplication.findUniqueOrThrow({
        where: { id: res.body.applications[0] }, include: { journalEntry: { include: { items: true } } },
      });
      expect(app.purchaseInvoiceId).toBe(s.piB.id);
      expect(money(app.appliedAmount.toString())).toBe('50000000.00');
      expect(app.appliedAt.toISOString().slice(0, 10)).toBe(day('02-28'));
      const je = app.journalEntry!;
      expect(je).toMatchObject({ status: 'Submitted', sourceType: 'DEPOSIT_OFFSET', sourceKey: `DEPOSIT_APPLICATION:${app.id}` });
      expect(je.date.toISOString().slice(0, 10)).toBe(day('02-28'));
      const ap = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'AP' } });
      const lines = je.items.map((i) => [i.accountId, i.partyId, money(i.debit.toString()), money(i.credit.toString())]);
      expect(lines).toEqual(expect.arrayContaining([
        [ap.accountId, w.supplierA.id, '50000000.00', '0.00'],
        [w.accounts.vendorDeposit.id, w.supplierA.id, '0.00', '50000000.00'],
      ]));
      expect(lines).toHaveLength(2);
    });
  });

  it('a FIFO offset on 15 Mar leaves out PI-C of 20 Mar although it falls due first: PI-A paid, PI-B 30 jt', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const res = await offsetVendor(w, s.depositId, { date: day('03-15'), offsetAmount: 50 * JT });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.applications).toHaveLength(2);

      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect(await piState(tx, s.piB.id)).toEqual({ outstanding: '30000000.00', status: 'PartiallyPaid' });
      expect(await piState(tx, s.piC.id)).toEqual({ outstanding: '40000000.00', status: 'Submitted' });
      const apps = await tx.vendorDepositApplication.findMany({ where: { depositPaymentId: s.depositId }, include: { journalEntry: true } });
      expect(apps.map((a) => a.appliedAt.toISOString().slice(0, 10))).toEqual([day('03-15'), day('03-15')]);
      expect(apps.map((a) => a.journalEntry!.date.toISOString().slice(0, 10))).toEqual([day('03-15'), day('03-15')]);
    });
  });

  it('a FIFO offset takes the invoice that falls due first, not the oldest one', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      await tx.purchaseInvoice.update({ where: { id: s.piB.id }, data: { dueDate: new Date(`${day('02-05')}T00:00:00.000Z`) } });
      const res = await offsetVendor(w, s.depositId, { date: day('03-15'), offsetAmount: 50 * JT });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await piState(tx, s.piB.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
    });
  });

  it('reads an empty allocations list as a FIFO offset', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const res = await offsetVendor(w, s.depositId, { date: day('03-15'), offsetAmount: 50 * JT, allocations: [] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.applications).toHaveLength(2);
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect(await piState(tx, s.piB.id)).toEqual({ outstanding: '30000000.00', status: 'PartiallyPaid' });
      expect(await piState(tx, s.piC.id)).toEqual({ outstanding: '40000000.00', status: 'Submitted' });
    });
  });

  it('a FIFO offset reads only the PIs it locked: a PI that opens after the lock stays out', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      await tx.purchaseInvoice.update({ where: { id: s.piB.id }, data: { status: 'Paid' } });
      // Stands in for a Pay cancelled by another transaction between the lock and the read.
      let reopened = false;
      state.pause = {
        pattern: /FROM purchase_invoices WHERE party_id[\s\S]*FOR UPDATE/,
        hook: async () => {
          await tx.purchaseInvoice.update({ where: { id: s.piB.id }, data: { status: 'Submitted' } });
          reopened = true;
        },
      };
      state.tx = withPause(tx);
      try {
        const res = await offsetVendor(w, s.depositId, { date: day('03-15'), offsetAmount: 50 * JT });
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(res.body.code).toBe(DEPOSIT_OFFSET_SHORT);
        expect(reopened).toBe(true);
      } finally {
        state.tx = tx;
        state.pause = null;
      }
      expect(await tx.vendorDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
      // The refused route rolled back to its savepoint, the reopening included.
      expect(await piState(tx, s.piB.id)).toEqual({ outstanding: '50000000.00', status: 'Paid' });
    });
  });

  it('refuses a FIFO offset the invoices dated on or before it cannot take, writing nothing', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const res = await offsetVendor(w, s.depositId, { date: day('02-15'), offsetAmount: 50 * JT });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DEPOSIT_OFFSET_SHORT);
      expect(await tx.vendorDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
    });
  });

  it('refuses an offset dated before the deposit or after today, and in a closed year', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const before = await offsetVendor(w, s.depositId, { date: day('01-31'), offsetAmount: 10 * JT });
      expect(before.status).toBe(400);
      expect(before.body.code).toBe(DEPOSIT_APPLY_BEFORE_DEPOSIT);
      const future = await offsetVendor(w, s.depositId, { date: day('04-04'), offsetAmount: 10 * JT });
      expect(future.status).toBe(400);
      expect(future.body.code).toBe(DEPOSIT_APPLY_FUTURE_DATE);
      expect((await offsetVendor(w, s.depositId, { date: '2322-02-30', offsetAmount: 10 * JT })).status).toBe(400);

      await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: true, closedAt: new Date() } });
      const closed = await offsetVendor(w, s.depositId, { date: day('02-28'), offsetAmount: 10 * JT });
      expect(closed.status).toBe(400);
      expect(closed.body.code).toBe(PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: false, closedAt: null } });

      expect(await tx.vendorDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await vendorCounter(tx, w.supplierA.id)).toBe('50000000.00');
    });
  });

  it('refuses chosen invoices that do not add up, repeat, owe less, postdate the offset or belong to another Supplier', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const other = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 10 * JT, partyId: w.supplierB.id });
      const cases: Array<[string, OffsetBody['allocations'], number, string]> = [
        ['sum', [{ invoiceId: s.piB.id, amount: 20 * JT }], 30 * JT, DEPOSIT_OFFSET_ALLOCATION_SUM],
        ['twice', [{ invoiceId: s.piA.id, amount: 5 * JT }, { invoiceId: s.piA.id, amount: 5 * JT }], 10 * JT, DEPOSIT_OFFSET_ALLOCATION_INVALID],
        ['owes less', [{ invoiceId: s.piA.id, amount: 31 * JT }], 31 * JT, DEPOSIT_OFFSET_ALLOCATION_INVALID],
        ['other Supplier', [{ invoiceId: other.id, amount: 10 * JT }], 10 * JT, DEPOSIT_OFFSET_ALLOCATION_INVALID],
        ['after the offset', [{ invoiceId: s.piC.id, amount: 10 * JT }], 10 * JT, DEPOSIT_APPLY_BEFORE_INVOICE],
        ['more than the deposit', [{ invoiceId: s.piB.id, amount: 50 * JT }, { invoiceId: s.piA.id, amount: 1 * JT }], 51 * JT, ''],
      ];
      for (const [label, allocations, offsetAmount, code] of cases) {
        const res = await offsetVendor(w, s.depositId, { date: day('03-15'), offsetAmount, allocations });
        expect(res.status, label).toBe(400);
        if (code) expect(res.body.code, label).toBe(code);
      }
      expect(await tx.vendorDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
      expect(await vendorCounter(tx, w.supplierA.id)).toBe('50000000.00');
    });
  });

  it('refuses an offset over the remaining deposit inside the service as well', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      const first = await offsetVendor(w, s.depositId, { date: day('03-15'), offsetAmount: 30 * JT, allocations: [{ invoiceId: s.piA.id, amount: 30 * JT }] });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const { offsetDepositInTx } = await import('../../services/depositSettlement');
      await expect(offsetDepositInTx(tx, {
        side: 'VENDOR', depositId: s.depositId, date: day('03-15'), amount: 21 * JT, userId: w.userId,
      })).rejects.toMatchObject({ code: DEPOSIT_OFFSET_EXCEEDS_REMAINING });
    });
  });

  it('runs the cash refund beside a FIFO offset on the same date', async () => {
    await inWorld(async (tx, w) => {
      const s = await supplierScene(tx, w);
      // The cash part needs the payment module and deposit.refund (PR-8.D3a).
      const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
      const res = await callRoute(vendorDepositsRouter, 'post', '/:id/refund', {
        ...refunder, params: { id: s.depositId },
        body: { date: day('03-15'), offsetAmount: 20 * JT, cashAmount: 10 * JT, cashAccountId: w.accounts.cash.id },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.cashJournalId).toBeTruthy();
      expect(await piState(tx, s.piA.id)).toEqual({ outstanding: '10000000.00', status: 'PartiallyPaid' });
      const deposit = await tx.payment.findUniqueOrThrow({ where: { id: s.depositId } });
      expect(money(deposit.refundedAmount.toString())).toBe('10000000.00');
      expect(await vendorCounter(tx, w.supplierA.id)).toBe('20000000.00');
    });
  });
});

d('targeted Customer deposit offset (E4-R8)', () => {
  /** Customer A: a 50 jt deposit of 1 Mar, INV-A 30 jt of 5 Mar and INV-B 40 jt of 10 Mar. */
  async function customerScene(tx: Tx, w: PaymentFlowWorld) {
    const deposit = await customerDeposit(tx, w, { day: day('03-01'), amount: 50 * JT });
    const invA: Doc = await salesInvoice(tx, w, { day: day('03-05'), amount: 30 * JT });
    const invB: Doc = await salesInvoice(tx, w, { day: day('03-10'), amount: 40 * JT });
    return { depositId: deposit.payment.id, invA, invB };
  }

  it('offsets [INV-B] although INV-A is older, dated 31 Mar', async () => {
    await inWorld(async (tx, w) => {
      const s = await customerScene(tx, w);
      const res = await offsetCustomer(w, s.depositId, {
        date: day('03-31'), offsetAmount: 40 * JT, allocations: [{ invoiceId: s.invB.id, amount: 40 * JT }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await siState(tx, s.invB.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect(await siState(tx, s.invA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
      expect(await customerCounter(tx, w.customerA.id)).toBe('10000000.00');

      const app = await tx.customerDepositApplication.findUniqueOrThrow({
        where: { id: res.body.applications[0] }, include: { journalEntry: { include: { items: true } } },
      });
      expect(app.appliedAt.toISOString().slice(0, 10)).toBe(day('03-31'));
      expect(app.journalEntry).toMatchObject({ sourceType: 'DEPOSIT_OFFSET', sourceKey: `DEPOSIT_APPLICATION:${app.id}` });
      expect(app.journalEntry!.date.toISOString().slice(0, 10)).toBe(day('03-31'));
      const ar = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'AR' } });
      const lines = app.journalEntry!.items.map((i) => [i.accountId, i.partyId, money(i.debit.toString()), money(i.credit.toString())]);
      expect(lines).toEqual(expect.arrayContaining([
        [w.accounts.customerDeposit.id, w.customerA.id, '40000000.00', '0.00'],
        [ar.accountId, w.customerA.id, '0.00', '40000000.00'],
      ]));
    });
  });

  it('a FIFO offset on 7 Mar only takes INV-A, and refuses the rest', async () => {
    await inWorld(async (tx, w) => {
      const s = await customerScene(tx, w);
      const short = await offsetCustomer(w, s.depositId, { date: day('03-07'), offsetAmount: 40 * JT });
      expect(short.status).toBe(400);
      expect(short.body.code).toBe(DEPOSIT_OFFSET_SHORT);
      const res = await offsetCustomer(w, s.depositId, { date: day('03-07'), offsetAmount: 30 * JT, allocations: [] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await siState(tx, s.invA.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect(await siState(tx, s.invB.id)).toEqual({ outstanding: '40000000.00', status: 'Submitted' });
      expect(await customerCounter(tx, w.customerA.id)).toBe('20000000.00');
    });
  });

  it('refuses an Invoice dated after the offset', async () => {
    await inWorld(async (tx, w) => {
      const s = await customerScene(tx, w);
      const res = await offsetCustomer(w, s.depositId, {
        date: day('03-07'), offsetAmount: 10 * JT, allocations: [{ invoiceId: s.invB.id, amount: 10 * JT }],
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DEPOSIT_APPLY_BEFORE_INVOICE);
      expect(await tx.customerDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
    });
  });
});

// ── Race: FIFO Supplier offset vs Pay (committed fixtures) ───────────────────────────────────────

type Outcome = { ok: true } | { ok: false; code?: string; message: string };

const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(
  () => ({ ok: true as const }),
  (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }),
);

/** Reports whether `p` is still pending after `ms`: the second transaction must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

const PI_LOCK = /FROM purchase_invoices[\s\S]*FOR UPDATE/;

/**
 * Starts `first`, pauses it right after its purchase invoice lock, starts `second` (which must wait),
 * then lets `first` go on. Both outcomes are returned once both transactions ended.
 */
async function race(first: () => Promise<Outcome>, second: () => Promise<Outcome>): Promise<[Outcome, Outcome]> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reachedNow!: () => void;
  const reached = new Promise<void>((r) => { reachedNow = r; });
  state.pause = { pattern: PI_LOCK, hook: async () => { reachedNow(); await held; } };
  const a = first();
  const early = await Promise.race([reached.then(() => null), a]);
  if (early) {
    state.pause = null;
    throw new Error(`race: the first transaction ended before its pause: ${JSON.stringify(early)}`);
  }
  const b = second();
  expect(await stillPending(b)).toBe(true);
  release();
  return Promise.all([a, b]);
}

/** Roles the fixture maps to its own leaf accounts; the previous rows are put back at cleanup. */
const MAPPED_ROLES = ['VENDOR_DEPOSIT'];

/**
 * Committed fixture, year 2322: a Supplier, a leaf Supplier deposit account (mapped to
 * VENDOR_DEPOSIT for the test), a purchase line account, a 50 jt deposit of 1 Feb, PI-A 30 jt of
 * 10 Feb and PI-B 50 jt of 20 Feb. The previous mapping and the stored balance of every shared
 * account a fixture journal touched are restored at cleanup, also when a delete fails.
 */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const cash = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  const balances = new Map((await prisma.account.findMany({ select: { id: true, balance: true } })).map((a) => [a.id, a.balance]));
  const mappings: SystemAccountMapping[] = await prisma.systemAccountMapping.findMany({ where: { role: { in: MAPPED_ROLES } } });
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const fy = await createFiscalYear(db, { year: YEAR });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const depositAccount = await prisma.account.create({
    data: { name: `IT-OFS UM ${t}`, accountNumber: `IT-OFS-UM-${t}`, accountType: 'ASSET', rootType: 'ASSET' },
  });
  const expense = await createPurchaseLineAccount(db);
  const supplier = await prisma.party.create({ data: { name: `IT-OFS Supplier ${t}`, partyType: 'Supplier', isActive: true } });

  /** Deletes by the Supplier, the fiscal year and the fixture accounts; runs as well when the setup fails halfway. */
  const cleanup = async () => {
    state.pause = null;
    const partyId = supplier.id;
    const fixtureAccountIds = [depositAccount.id, expense.id];
    const journalWhere = { OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId } } }, { items: { some: { accountId: { in: fixtureAccountIds } } } }] };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    const touched = await prisma.journalItem.findMany({ where: { journalEntryId: { in: journalIds } }, select: { accountId: true }, distinct: ['accountId'] });
    const shared = [...new Set([cash.id, ...touched.map((i) => i.accountId)])].filter((id) => balances.has(id));
    try {
      await prisma.vendorDepositApplication.deleteMany({ where: { depositPayment: { partyId } } });
      // payment_allocations is append-only (PR-8.P2): the purge helper deletes them with the payments.
      await prisma.paymentSplit.deleteMany({ where: { payment: { partyId } } });
      await purgePayments(prisma, { partyId });
      await prisma.purchaseInvoiceItem.deleteMany({ where: { purchaseInvoice: { partyId } } });
      await prisma.purchaseInvoice.deleteMany({ where: { partyId } });
      await prisma.accountingLedgerEntry.deleteMany({
        where: { OR: [{ fiscalYearId: fy.id }, { partyId }, { accountId: { in: fixtureAccountIds } }, { referenceId: { in: journalIds } }] },
      });
      await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
      await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    } finally {
      await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
      for (const m of mappings) await prisma.systemAccountMapping.create({ data: m });
      for (const id of shared) await prisma.account.update({ where: { id }, data: { balance: balances.get(id) } });
      systemAccounts.invalidateCache();
    }
    await prisma.account.deleteMany({ where: { id: { in: fixtureAccountIds } } });
    await prisma.party.delete({ where: { id: partyId } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
  };

  const committed = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 30000 });
  const build = async () => {
    await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
    await prisma.systemAccountMapping.create({ data: { role: 'VENDOR_DEPOSIT', accountId: depositAccount.id } });
    systemAccounts.invalidateCache();
    const deposit = await committed((tx) => submitPaymentInTx(tx, {
      date: day('02-01'), partyId: supplier.id, paymentType: 'VendorDeposit', accountId: cash.id, amount: 50 * JT,
    }, user.id));
    const pi = (date: string, amount: number) => committed((tx) => submitPurchaseInvoiceInTx(tx, {
      date, partyId: supplier.id,
      items: [piServiceLine(expense.id, { itemName: 'IT-OFS jasa', rate: amount, timbanganDiterima: 1 })],
    }, user.id));
    const piA = await pi(day('02-10'), 30 * JT);
    const piB = await pi(day('02-20'), 50 * JT);
    return { deposit, piA, piB };
  };

  let built: Awaited<ReturnType<typeof build>>;
  try {
    built = await build();
  } catch (e) {
    await cleanup();
    throw e;
  }
  const { deposit, piA, piB } = built;

  /** FIFO offset of 40 jt on 28 Feb through the route. */
  const offset = async (): Promise<Outcome> => {
    const r = await callRoute(vendorDepositsRouter, 'post', '/:id/refund', {
      params: { id: deposit.payment.id }, userId: user.id, body: { date: day('02-28'), offsetAmount: 40 * JT, cashAmount: 0 },
    });
    return r.status === 200 ? { ok: true } : { ok: false, message: `${r.status} ${JSON.stringify(r.body)}` };
  };
  /** A Pay of 20 jt on 1 Mar; it settles the oldest open PIs. */
  const payTwenty = () => outcome(appPrisma.$transaction((tx: Tx) => submitPaymentInTx(tx, {
    date: day('03-01'), partyId: supplier.id, paymentType: 'Pay', accountId: cash.id, amount: 20 * JT,
  }, user.id), { timeout: 30000 }));

  /** Outstanding per PI, and the check grand total − outstanding = active applications + allocations. */
  const settled = async () => {
    const rows = [];
    for (const id of [piA.id, piB.id]) {
      const inv = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id } });
      const apps = await prisma.vendorDepositApplication.aggregate({ where: { purchaseInvoiceId: id, isCancelled: false }, _sum: { appliedAmount: true } });
      const allocs = await prisma.paymentAllocation.aggregate({ where: { invoiceId: id }, _sum: { allocatedAmount: true } });
      const paid = new Decimal(apps._sum.appliedAmount?.toString() ?? 0).plus(allocs._sum.allocatedAmount?.toString() ?? 0);
      expect(money(new Decimal(inv.grandTotal.toString()).minus(inv.outstanding.toString())), inv.invoiceNumber).toBe(money(paid));
      rows.push({ outstanding: money(inv.outstanding.toString()), status: inv.status });
    }
    return rows;
  };

  return { offset, payTwenty, settled, assertClean: () => assertArApClean(db, [supplier.id]), cleanup };
}

d('FIFO Supplier offset vs Pay to the same PIs (committed race)', () => {
  const OK = { ok: true };

  async function withFixture(fn: (f: Awaited<ReturnType<typeof committedSetup>>) => Promise<void>) {
    state.client = prisma;
    clockAt(`${TODAY}T12:00:00+07:00`);
    try {
      const f = await committedSetup();
      try {
        await fn(f);
        await f.assertClean();
      } finally {
        await f.cleanup();
      }
    } finally {
      vi.useRealTimers();
      state.client = null;
    }
  }

  it('offset first, then the Pay: the Pay settles what the offset left on PI-B', async () => {
    await withFixture(async (f) => {
      expect(await race(f.offset, f.payTwenty)).toEqual([OK, OK]);
      expect(await f.settled()).toEqual([
        { outstanding: '0.00', status: 'Paid' },
        { outstanding: '20000000.00', status: 'PartiallyPaid' },
      ]);
    });
  });

  it('Pay first, then the offset: the offset reads PI-A after the Pay, takes its last 10 jt and 30 jt of PI-B', async () => {
    await withFixture(async (f) => {
      expect(await race(f.payTwenty, f.offset)).toEqual([OK, OK]);
      expect(await f.settled()).toEqual([
        { outstanding: '0.00', status: 'Paid' },
        { outstanding: '20000000.00', status: 'PartiallyPaid' },
      ]);
    });
  });
});
