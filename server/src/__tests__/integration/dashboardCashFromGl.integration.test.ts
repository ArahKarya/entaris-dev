/**
 * Integration test: dashboard cash widgets from the ledger (E2-R20, plan step 9 PR-9.K2), fixture
 * year 2413.
 *
 * GET /dashboard/cash-flow and GET /dashboard/cash-position through the route, in a rollback
 * transaction on the report fixture leaves, two of them mapped to CASH (Bank, BNI). Figures are
 * deltas against the same widget read before the fixture posts:
 * - the widget's net = the cash flow report's net change for the same range: an OPENING journal, a
 *   close journal and a transfer Bank -> BNI show nothing; a 280 jt receipt net of 2.5 jt
 *   commission is 277.5 jt in;
 * - a payment request payment (SYSTEM_DOC journal, no Payment row) and a cash book entry (CASH_BOOK)
 *   now count, which the Payment-based widget missed;
 * - a document that both receives and moves money between cash accounts counts only what came in;
 * - days are WIB business days (00:30 WIB on 1 August is 1 August);
 * - the cash position is the ledger balance per CASH account at the end of `date` (default today),
 *   = the cash flow closing cash; an inactive CASH account is listed only while it holds a balance;
 * - invalid dates are 400; volume: 5,000 ledger rows (2,500 cash lines in 50 journals over 50 days),
 *   all counted by the one grouped query.
 * Every test that posts ends with assertReportsAgree.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import dashboardRouter from '../../routes/dashboard';
import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import { postJournalInTx } from '../../services/paymentRequestService';
import { cashBookJournalRule } from '../../services/ledger/accountGuard';
import {
  assertReportsAgree, createReportWorld, leaf, mapCashAccount, postReportJournal, postVolume, type ReportAccount, type ReportWorld,
} from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2413;
const JT = 1_000_000;
/** The volume test posts 5,000 rows through postJournal; the rollback transaction and the test get this long. */
const VOLUME_TIMEOUT = 300_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface CashWorld extends ReportWorld {
  bni: ReportAccount;
  retained: ReportAccount;
}

async function inRollback(fn: (tx: Tx, w: CashWorld) => Promise<void>, agree = true) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createReportWorld(tx, Y);
        const w: CashWorld = {
          ...base,
          bni: await leaf(tx, 'BNI', 'ASSET', 'CURRENT_ASSET', 'CASH'),
          retained: await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING'),
        };
        await mapCashAccount(tx, w.accounts.cash.id);
        await mapCashAccount(tx, w.bni.id);
        await fn(tx, w);
        if (agree) await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: w.fy.startDay });
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: VOLUME_TIMEOUT });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

interface Widget {
  days: Array<{ date: string; cashIn: number; cashOut: number }>;
  totalIn: number;
  totalOut: number;
  net: number;
}

const widget = async (startDate: string, endDate: string): Promise<Widget> => {
  const r = await callRoute(dashboardRouter, 'get', '/cash-flow', { query: { startDate, endDate } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const cashFlow = async (startDate: string, endDate: string) => {
  const r = await callRoute(reportsRouter, 'get', '/cash-flow', { query: { startDate, endDate } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const position = async (date?: string) => {
  const r = await callRoute(dashboardRouter, 'get', '/cash-position', { query: date ? { date } : {} });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { asOf: string; accounts: Array<{ accountId: string; balance: number }>; total: number };
};

const rp = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const sub = (a: number, b: number) => rp(new Decimal(a).sub(b));
/** Per-day [in, out] of `after` minus `before`, days without a change left out. */
function dayDelta(before: Widget, after: Widget): Record<string, [string, string]> {
  const of = (w: Widget) => new Map(w.days.map((x) => [x.date, x]));
  const b = of(before);
  const out: Record<string, [string, string]> = {};
  for (const x of after.days) {
    const p = b.get(x.date) ?? { cashIn: 0, cashOut: 0 };
    const delta: [string, string] = [sub(x.cashIn, p.cashIn), sub(x.cashOut, p.cashOut)];
    if (delta.some((v) => v !== '0.00')) out[x.date] = delta;
  }
  return out;
}
const totals = (before: Widget, after: Widget) => ({
  totalIn: sub(after.totalIn, before.totalIn), totalOut: sub(after.totalOut, before.totalOut), net: sub(after.net, before.net),
});

/** June: the journals of every module that touches cash, and the ones that are no cash flow. */
async function june(tx: Tx, w: CashWorld) {
  const { cash: bank, capital, receivable, expense } = w.accounts;
  const post = (at: string, lines: Parameters<typeof postReportJournal>[2]['lines'], sourceType?: 'OPENING' | 'FY_CLOSE') =>
    postReportJournal(tx, w, { at, lines, sourceType });
  await post(`${Y}-06-01`, [{ accountId: bank.id, debit: 500 * JT }, { accountId: capital.id, credit: 500 * JT }], 'OPENING');
  await post(`${Y}-06-05`, [{ accountId: bank.id, debit: 200 * JT }, { accountId: capital.id, credit: 200 * JT }]);
  await post(`${Y}-06-10`, [
    { accountId: bank.id, debit: 277.5 * JT }, { accountId: expense.id, debit: 2.5 * JT },
    { accountId: receivable.id, credit: 280 * JT, partyId: w.customer.id },
  ]);
  await post(`${Y}-06-20`, [{ accountId: w.bni.id, debit: 50 * JT }, { accountId: bank.id, credit: 50 * JT }]);
  await post(`${Y}-06-30`, [{ accountId: capital.id, debit: 10 * JT }, { accountId: w.retained.id, credit: 10 * JT }], 'FY_CLOSE');
  const now = new Date();
  // A payment request paid from BNI: the poster payPaymentRequestInTx uses, no Payment row.
  await postJournalInTx(tx, {
    date: new Date(`${Y}-06-12T03:00:00.000Z`), narration: 'IT-RF Pengajuan Pembayaran', fiscalYearId: w.fy.id, actorId: w.userId, now,
    lines: [
      { accountId: expense.id, debit: 30 * JT, credit: 0, description: 'Sewa' },
      { accountId: w.bni.id, debit: 0, credit: 30 * JT, description: 'Sewa' },
    ],
  });
  // A cash book row (Buku Kas) paid from the bank.
  await postJournalInTx(tx, {
    date: new Date(`${Y}-06-12T05:00:00.000Z`), narration: 'IT-RF Buku Kas', fiscalYearId: w.fy.id, actorId: w.userId, now,
    sourceType: 'CASH_BOOK', accountRule: cashBookJournalRule(false),
    lines: [
      { accountId: expense.id, debit: 12 * JT, credit: 0, description: 'Bensin' },
      { accountId: bank.id, debit: 0, credit: 12 * JT, description: 'Bensin' },
    ],
  });
}

d('dashboard cash widgets from the ledger (year 2413)', () => {
  it('the widget equals the cash flow of the same range; payment requests and the cash book count, Payment rows not needed', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-06-01`, `${Y}-06-30`] as const;
      const before = await widget(...range);
      const flowBefore = await cashFlow(...range);
      const paymentsBefore = await tx.payment.count();
      await june(tx, w);
      const after = await widget(...range);
      const flowAfter = await cashFlow(...range);

      expect(await tx.payment.count()).toBe(paymentsBefore);
      expect(dayDelta(before, after)).toEqual({
        [`${Y}-06-05`]: [rp(200 * JT), rp(0)],
        [`${Y}-06-10`]: [rp(277.5 * JT), rp(0)],
        [`${Y}-06-12`]: [rp(0), rp(42 * JT)],
      });
      expect(totals(before, after)).toEqual({ totalIn: rp(477.5 * JT), totalOut: rp(42 * JT), net: rp(435.5 * JT) });
      expect(sub(after.net, before.net)).toBe(sub(flowAfter.netChange, flowBefore.netChange));
      expect(after).toEqual(expect.objectContaining({ startDate: range[0], endDate: range[1] }));
    });
  }, 120_000);

  it('a document that also moves money between cash accounts counts only what came in', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-07-01`, `${Y}-07-31`] as const;
      const before = await widget(...range);
      const flowBefore = await cashFlow(...range);
      await postReportJournal(tx, w, {
        at: `${Y}-07-03`,
        lines: [
          { accountId: w.accounts.cash.id, debit: 100 * JT }, { accountId: w.bni.id, credit: 30 * JT },
          { accountId: w.accounts.receivable.id, credit: 70 * JT, partyId: w.customer.id },
        ],
      });
      const after = await widget(...range);
      expect(dayDelta(before, after)).toEqual({ [`${Y}-07-03`]: [rp(70 * JT), rp(0)] });
      expect(sub(after.net, before.net)).toBe(sub((await cashFlow(...range)).netChange, flowBefore.netChange));
    });
  }, 60_000);

  it('buckets by WIB business day: 00:30 WIB on 1 August is 1 August, 23:30 WIB on 31 July is 31 July', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-07-30`, `${Y}-08-02`] as const;
      const before = await widget(...range);
      const flowBefore = await cashFlow(...range);
      const { cash: bank, capital } = w.accounts;
      await postReportJournal(tx, w, {
        at: new Date(`${Y}-08-01T00:30:00.000+07:00`), // 17:30 UTC on 31 July
        lines: [{ accountId: bank.id, debit: 4 * JT }, { accountId: capital.id, credit: 4 * JT }],
      });
      await postReportJournal(tx, w, {
        at: new Date(`${Y}-07-31T23:30:00.000+07:00`),
        lines: [{ accountId: capital.id, debit: 3 * JT }, { accountId: bank.id, credit: 3 * JT }],
      });
      const after = await widget(...range);
      expect(dayDelta(before, after)).toEqual({ [`${Y}-07-31`]: [rp(0), rp(3 * JT)], [`${Y}-08-01`]: [rp(4 * JT), rp(0)] });
      expect(sub(after.net, before.net)).toBe(sub((await cashFlow(...range)).netChange, flowBefore.netChange));
    });
  }, 60_000);

  it('cash position: ledger balance per CASH account at the date = cash flow closing cash; inactive accounts only with a balance', async () => {
    await inRollback(async (tx, w) => {
      const day = `${Y}-06-30`;
      const idle = await leaf(tx, 'KAS-LAMA', 'ASSET', 'CURRENT_ASSET', 'CASH');
      const closed = await leaf(tx, 'BANK-TUTUP', 'ASSET', 'CURRENT_ASSET', 'CASH');
      await mapCashAccount(tx, idle.id);
      await mapCashAccount(tx, closed.id);
      const before = await position(day);
      const flowBefore = await cashFlow(w.fy.startDay, day);
      await june(tx, w);
      await postReportJournal(tx, w, { at: `${Y}-06-25`, lines: [{ accountId: closed.id, debit: 7 * JT }, { accountId: w.accounts.capital.id, credit: 7 * JT }] });
      await tx.account.updateMany({ where: { id: { in: [idle.id, closed.id] } }, data: { isActive: false } });
      // After the date: not in the position as of 30 June.
      await postReportJournal(tx, w, { at: `${Y}-07-02`, lines: [{ accountId: w.bni.id, debit: 1 * JT }, { accountId: w.accounts.capital.id, credit: 1 * JT }] });

      const after = await position(day);
      const balanceOf = (id: string) => after.accounts.find((a) => a.accountId === id)?.balance;
      expect(after.asOf).toBe(day);
      expect(balanceOf(w.accounts.cash.id)).toBe(915.5 * JT); // 500 + 200 + 277.5 - 50 - 12
      expect(balanceOf(w.bni.id)).toBe(20 * JT); // 50 - 30
      expect(balanceOf(closed.id)).toBe(7 * JT);
      expect(balanceOf(idle.id)).toBeUndefined();
      expect(sub(after.total, before.total)).toBe(rp(942.5 * JT));
      const flowAfter = await cashFlow(w.fy.startDay, day);
      expect(sub(after.total, before.total)).toBe(sub(flowAfter.closingCash, flowBefore.closingCash));
      expect(rp(after.accounts.reduce((s, a) => s.add(a.balance), new Decimal(0)))).toBe(rp(after.total));
      expect((await position()).asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  }, 120_000);

  it('refuses invalid dates with 400', async () => {
    await inRollback(async () => {
      expect((await callRoute(dashboardRouter, 'get', '/cash-position', { query: { date: `${Y}-02-30` } })).status).toBe(400);
      expect((await callRoute(dashboardRouter, 'get', '/cash-flow', { query: { startDate: 'kemarin' } })).status).toBe(400);
      expect((await callRoute(dashboardRouter, 'get', '/cash-flow', { query: { startDate: `${Y}-07-01`, endDate: `${Y}-06-30` } })).status)
        .toBe(400);
    }, false);
  }, 60_000);

  it('volume: 5,000 ledger rows, 2,500 of them cash lines, are all counted', async () => {
    await inRollback(async (tx, w) => {
      const range = [`${Y}-08-01`, `${Y}-09-30`] as const;
      const before = await widget(...range);
      const flowBefore = await cashFlow(...range);
      const journals = 50;
      const pairs = 50;
      const total = await postVolume(tx, w, { firstDay: range[0], journals, pairs, debitId: w.accounts.cash.id, creditId: w.accounts.revenue.id });
      const after = await widget(...range);
      expect(totals(before, after)).toEqual({ totalIn: total.toFixed(2), totalOut: rp(0), net: total.toFixed(2) });
      expect(Object.keys(dayDelta(before, after))).toHaveLength(journals);
      expect(sub(after.net, before.net)).toBe(sub((await cashFlow(...range)).netChange, flowBefore.netChange));
    });
  }, VOLUME_TIMEOUT);
});
