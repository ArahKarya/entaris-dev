/**
 * Integration test: dated Supplier deposit apply and its cancel through services/depositSettlement.ts
 * (plan step 8 PR-8.D1a, E5-R7 apply part), called through the vendor deposit routes.
 * - Acceptance E5-R7: a deposit applied to PI-B on 28 Feb (input on 3 Apr) posts its journal on
 *   28 Feb through postJournal (DEPOSIT_OFFSET, DEPOSIT_APPLICATION:<id>), dates the application 28
 *   Feb, lowers only PI-B and the Supplier's deposit counter; without a date it is dated today.
 * - A date before the deposit, before the invoice, or after today is refused with its code, and a
 *   date in a closed fiscal year with PERIOD_CLOSED; nothing is written.
 * - The cancel restores the PI outstanding through the outstanding helper (status Submitted again),
 *   voids the journal and restores the counter; a second cancel and a cancel in a closed year are refused.
 * Every scenario runs in a rollback transaction on fixtures made here (paymentFlowFixture), fiscal
 * year 2321, and ends with assertArApClean.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, purchaseInvoice, vendorDeposit, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { PERIOD_CLOSED } from '../../utils/periodGuard';
import {
  DEPOSIT_APPLY_BEFORE_DEPOSIT, DEPOSIT_APPLY_BEFORE_INVOICE, DEPOSIT_APPLY_FUTURE_DATE,
} from '../../services/depositSettlement';
import vendorDepositsRouter from '../../routes/vendorDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2321;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;
/** The day the user enters the applications (business time zone). */
const TODAY = day('04-03');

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
  piA: { id: string; invoiceNumber: string };
  piB: { id: string; invoiceNumber: string };
}

/**
 * Runs fn in a rollback transaction on a clock at 3 Apr: a 50 jt Supplier deposit of 1 Feb, PI-A
 * 30 jt of 10 Feb and PI-B 50 jt of 20 Feb, all of Supplier A. Ends with assertArApClean.
 */
async function inScene(fn: (tx: Tx, s: Scene) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      clockAt(`${TODAY}T10:00:00+07:00`);
      try {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const deposit = await vendorDeposit(tx, w, { day: day('02-01'), amount: 50 * JT });
        const piA = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 30 * JT });
        const piB = await purchaseInvoice(tx, w, { day: day('02-20'), amount: 50 * JT });
        await fn(tx, { w, depositId: deposit.payment.id, piA, piB });
        await assertArApClean(tx, [w.supplierA.id]);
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

function apply(s: Scene, body: { amount: number; date?: string; invoiceId?: string }) {
  return callRoute(vendorDepositsRouter, 'post', '/apply', {
    userId: s.w.userId,
    body: { depositPaymentId: s.depositId, purchaseInvoiceId: body.invoiceId ?? s.piB.id, amount: body.amount, date: body.date },
  });
}

async function cancelApply(tx: Tx, applicationId: string) {
  const user = await createCapUser(tx, ['doc.cancel']);
  return callRoute(vendorDepositsRouter, 'post', '/apply/:id/cancel', {
    ...user, params: { id: applicationId }, body: { reason: 'Salah Invoice' },
  });
}

async function invoiceState(tx: Tx, id: string) {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return { outstanding: money(pi.outstanding.toString()), status: pi.status };
}

async function depositCounter(tx: Tx, partyId: string): Promise<string> {
  return money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).depositBalance.toString());
}

d('dated Supplier deposit apply (E5-R7)', () => {
  it('applies to PI-B on 28 Feb: journal and application dated 28 Feb, only PI-B lowered', async () => {
    await inScene(async (tx, s) => {
      const res = await apply(s, { amount: 20 * JT, date: day('02-28') });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const app = await tx.vendorDepositApplication.findUniqueOrThrow({
        where: { id: res.body.id }, include: { journalEntry: { include: { items: true } } },
      });
      expect(app.appliedAt.toISOString().slice(0, 10)).toBe(day('02-28'));
      expect(money(app.appliedAmount.toString())).toBe('20000000.00');
      const je = app.journalEntry!;
      expect(je).toMatchObject({ status: 'Submitted', sourceType: 'DEPOSIT_OFFSET', sourceKey: `DEPOSIT_APPLICATION:${app.id}` });
      expect(je.date.toISOString().slice(0, 10)).toBe(day('02-28'));
      expect(je.fiscalYearId).toBe(s.w.fyId);
      const ap = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'AP' } });
      const lines = je.items.map((i) => [i.accountId, i.partyId, money(i.debit.toString()), money(i.credit.toString())]);
      expect(lines).toEqual(expect.arrayContaining([
        [ap.accountId, s.w.supplierA.id, '20000000.00', '0.00'],
        [s.w.accounts.vendorDeposit.id, s.w.supplierA.id, '0.00', '20000000.00'],
      ]));
      expect(lines).toHaveLength(2);
      const ledger = await tx.accountingLedgerEntry.findMany({ where: { referenceId: je.id } });
      expect(ledger.map((l) => l.date.toISOString().slice(0, 10))).toEqual([day('02-28'), day('02-28')]);

      expect(await invoiceState(tx, s.piB.id)).toEqual({ outstanding: '30000000.00', status: 'PartiallyPaid' });
      expect(await invoiceState(tx, s.piA.id)).toEqual({ outstanding: '30000000.00', status: 'Submitted' });
      expect(await depositCounter(tx, s.w.supplierA.id)).toBe('30000000.00');
    });
  });

  it('dates an application without a date on today, and settles PI-A in full', async () => {
    await inScene(async (tx, s) => {
      const res = await apply(s, { amount: 30 * JT, invoiceId: s.piA.id });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const app = await tx.vendorDepositApplication.findUniqueOrThrow({ where: { id: res.body.id }, include: { journalEntry: true } });
      expect(app.appliedAt.toISOString().slice(0, 10)).toBe(TODAY);
      expect(app.journalEntry!.date.toISOString().slice(0, 10)).toBe(TODAY);
      expect(await invoiceState(tx, s.piA.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
    });
  });

  it('refuses a date before the deposit, before the invoice or after today, writing nothing', async () => {
    await inScene(async (tx, s) => {
      const cases: Array<[string, string]> = [
        [day('01-31'), DEPOSIT_APPLY_BEFORE_DEPOSIT],
        [day('02-15'), DEPOSIT_APPLY_BEFORE_INVOICE],
        [day('04-04'), DEPOSIT_APPLY_FUTURE_DATE],
      ];
      for (const [date, code] of cases) {
        const res = await apply(s, { amount: 10 * JT, date });
        expect(res.status, date).toBe(400);
        expect(res.body.code, date).toBe(code);
      }
      expect((await apply(s, { amount: 10 * JT, date: '2321-02-30' })).status).toBe(400);
      expect(await tx.vendorDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await invoiceState(tx, s.piB.id)).toEqual({ outstanding: '50000000.00', status: 'Submitted' });
      expect(await depositCounter(tx, s.w.supplierA.id)).toBe('50000000.00');
    });
  });

  it('refuses a date in a closed fiscal year with PERIOD_CLOSED', async () => {
    await inScene(async (tx, s) => {
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: true, closedAt: new Date() } });
      const res = await apply(s, { amount: 10 * JT, date: day('02-28') });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: false, closedAt: null } });
      expect(await tx.vendorDepositApplication.count({ where: { depositPaymentId: s.depositId } })).toBe(0);
      expect(await invoiceState(tx, s.piB.id)).toEqual({ outstanding: '50000000.00', status: 'Submitted' });
    });
  });
});

d('Supplier deposit apply cancel', () => {
  it('restores the PI outstanding through the helper, voids the journal and restores the counter', async () => {
    await inScene(async (tx, s) => {
      const applied = await apply(s, { amount: 50 * JT, date: day('02-28') });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      expect(await invoiceState(tx, s.piB.id)).toEqual({ outstanding: '0.00', status: 'Paid' });

      const res = await cancelApply(tx, applied.body.id);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: applied.body.id, status: 'Cancelled' });
      const app = await tx.vendorDepositApplication.findUniqueOrThrow({ where: { id: applied.body.id }, include: { journalEntry: true } });
      expect(app.isCancelled).toBe(true);
      expect(app.journalEntry).toMatchObject({ status: 'Cancelled', cancelReason: 'Salah Invoice' });
      expect(await tx.accountingLedgerEntry.count({ where: { referenceId: app.journalEntryId!, isCancelled: false } })).toBe(0);
      expect(await invoiceState(tx, s.piB.id)).toEqual({ outstanding: '50000000.00', status: 'Submitted' });
      expect(await depositCounter(tx, s.w.supplierA.id)).toBe('50000000.00');

      const again = await cancelApply(tx, applied.body.id);
      expect(again.status).toBe(400);
      expect(again.body.error).toBe('Aplikasi sudah dibatalkan.');
    });
  });

  it('refuses the cancel when the application year is closed, leaving it active', async () => {
    await inScene(async (tx, s) => {
      const applied = await apply(s, { amount: 20 * JT, date: day('02-28') });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: true, closedAt: new Date() } });
      const res = await cancelApply(tx, applied.body.id);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(PERIOD_CLOSED);
      await tx.fiscalYear.update({ where: { id: s.w.fyId }, data: { isClosed: false, closedAt: null } });
      const app = await tx.vendorDepositApplication.findUniqueOrThrow({ where: { id: applied.body.id } });
      expect(app.isCancelled).toBe(false);
      expect(await invoiceState(tx, s.piB.id)).toEqual({ outstanding: '30000000.00', status: 'PartiallyPaid' });
    });
  });
});
