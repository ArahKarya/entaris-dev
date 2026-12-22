/**
 * Integration test: trial balance with opening, movement and closing (PR-9.L1, E2-R17, G-45, G-69),
 * fixture year 2404, through GET /reports/trial-balance (what the page, the PDF bundle and AIRA read).
 *
 * Everything runs in a rollback transaction on fixture leaves (reportFixture). Rows of fixture
 * accounts are compared absolutely; the report totals cover every account in the database, so they
 * are compared as the delta between a call before and after the fixture postings, and `balanced`
 * only as unchanged by the fixture (the absolute check lives in the buildTrialBalanceReport unit test).
 * - acceptance E2-R17: Kas opening 500 jt, March DR 100 jt CR 90 jt -> closing debit 510 jt;
 * - an account that became a group (legacy COGS on '5') and an inactive one still list, flagged;
 * - totals over all rows; the fixture's delta is balanced per column pair; a voided journal is ignored;
 * - no startDate: opening 0, closing = everything; invalid or reversed dates -> 400;
 * - volume: 5,000 ledger rows in one month.
 * Every test ends with assertReportsAgree.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import type { TrialBalanceReport, TrialBalanceRow, TrialBalanceTotals } from '../../utils/trialBalance';
import { assertReportsAgree, createReportWorld, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2404;
const JT = 1_000_000;
const MARCH = { startDate: `${Y}-03-01`, endDate: `${Y}-03-31` };
/** The volume test posts 5,000 rows through postJournal; the rollback transaction and the test get this long. */
const VOLUME_TIMEOUT = 300_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx, w: ReportWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createReportWorld(tx, Y);
        await fn(tx, w);
        await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: w.fy.startDay });
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: VOLUME_TIMEOUT });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

async function trialBalance(query: Record<string, string>): Promise<TrialBalanceReport> {
  const r = await callRoute(reportsRouter, 'get', '/trial-balance', { query });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as TrialBalanceReport;
}

const rowOf = (report: TrialBalanceReport, id: string): TrialBalanceRow | undefined => report.rows.find((r) => r.id === id);

/** after - before per total column, exact. */
function totalsDelta(before: TrialBalanceTotals, after: TrialBalanceTotals): Record<keyof TrialBalanceTotals, string> {
  const keys = Object.keys(after) as Array<keyof TrialBalanceTotals>;
  return Object.fromEntries(keys.map((k) => [k, new Decimal(after[k]).minus(before[k]).toFixed(2)])) as Record<keyof TrialBalanceTotals, string>;
}

const money = (n: number) => new Decimal(n).toFixed(2);

/** The fixture's own effect is balanced: debit delta = credit delta for opening, movement and closing. */
function expectDeltaBalanced(delta: Record<keyof TrialBalanceTotals, string>) {
  expect(delta.openingDebit, 'opening').toBe(delta.openingCredit);
  expect(delta.debit, 'movement').toBe(delta.credit);
  expect(delta.closingDebit, 'closing').toBe(delta.closingCredit);
}

d('trial balance with opening, movement and closing (year 2404)', () => {
  it('Kas opening 500 jt, March DR 100 / CR 90 -> closing debit 510 jt; group and inactive accounts listed; totals balanced', async () => {
    await inRollback(async (tx, w) => {
      const { cash, capital, revenue, expense } = w.accounts;
      const before = await trialBalance(MARCH);
      const allBefore = await trialBalance({ endDate: MARCH.endDate });

      await postReportJournal(tx, w, { at: `${Y}-01-02`, sourceType: 'OPENING', lines: [{ accountId: cash.id, debit: 500 * JT }, { accountId: capital.id, credit: 500 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-10`, lines: [{ accountId: cash.id, debit: 100 * JT }, { accountId: revenue.id, credit: 100 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-20`, lines: [{ accountId: expense.id, debit: 60 * JT }, { accountId: cash.id, credit: 60 * JT }] });
      const voided = await postReportJournal(tx, w, { at: `${Y}-03-15`, lines: [{ accountId: cash.id, debit: 40 * JT }, { accountId: revenue.id, credit: 40 * JT }] });
      expect(await voidJournalByIdInTx(tx, voided.journal.id)).toBe(true);

      // Legacy COGS posted to an account that is now group '5', and an account deactivated after
      // its posting: the guard refuses both today, so post on the leaf and convert afterwards.
      const cogsGroup = await tx.account.create({ data: { name: 'IT-TB Beban Pokok (grup)', accountNumber: `IT-TB-5-${Date.now()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      await postReportJournal(tx, w, { at: `${Y}-03-25`, lines: [{ accountId: cogsGroup.id, debit: 30 * JT }, { accountId: cash.id, credit: 30 * JT }] });
      await tx.account.update({ where: { id: cogsGroup.id }, data: { isGroup: true } });
      await tx.account.update({ where: { id: expense.id }, data: { isActive: false } });

      const after = await trialBalance(MARCH);
      expect(rowOf(after, cash.id)).toMatchObject({
        openingDebit: 500 * JT, openingCredit: 0, openingBalance: 500 * JT,
        debit: 100 * JT, credit: 90 * JT, balance: 10 * JT,
        closingDebit: 510 * JT, closingCredit: 0, closingBalance: 510 * JT,
        isGroup: false, isActive: true,
      });
      expect(rowOf(after, capital.id)).toMatchObject({ openingCredit: 500 * JT, debit: 0, credit: 0, closingCredit: 500 * JT });
      expect(rowOf(after, revenue.id)).toMatchObject({ openingCredit: 0, credit: 100 * JT, closingCredit: 100 * JT, balance: 100 * JT });
      expect(rowOf(after, cogsGroup.id)).toMatchObject({ isGroup: true, debit: 30 * JT, closingDebit: 30 * JT });
      expect(rowOf(after, expense.id)).toMatchObject({ isActive: false, debit: 60 * JT, closingDebit: 60 * JT });

      // Totals over every row; the fixture adds a balanced 500 jt opening and 190 jt of March movement.
      const delta = totalsDelta(before.totals, after.totals);
      expectDeltaBalanced(delta);
      expect(after.balanced).toBe(before.balanced);
      expect(delta).toEqual({
        openingDebit: money(500 * JT), openingCredit: money(500 * JT),
        debit: money(190 * JT), credit: money(190 * JT),
        closingDebit: money(600 * JT), closingCredit: money(600 * JT),
      });
      const column = (k: keyof TrialBalanceTotals) => after.rows.reduce((s, r) => s.plus(r[k]), new Decimal(0)).toFixed(2);
      for (const k of Object.keys(after.totals) as Array<keyof TrialBalanceTotals>) expect(column(k), k).toBe(money(after.totals[k]));

      // Without startDate: no opening, the closing is the same and the movement holds everything.
      const all = await trialBalance({ endDate: MARCH.endDate });
      expect(rowOf(all, cash.id)).toMatchObject({ openingDebit: 0, debit: 600 * JT, credit: 90 * JT, closingDebit: 510 * JT, balance: 510 * JT });
      expect(all.totals.openingDebit).toBe(0);
      expect(all.totals.openingCredit).toBe(0);
      const allDelta = totalsDelta(allBefore.totals, all.totals);
      expectDeltaBalanced(allDelta);
      expect(allDelta).toMatchObject({ debit: money(690 * JT), credit: money(690 * JT), closingDebit: money(600 * JT), closingCredit: money(600 * JT) });
      expect(all.balanced).toBe(allBefore.balanced);
    });
  });

  it('answers 400 on an invalid date and on a start after the end', async () => {
    await inRollback(async () => {
      const bad = await callRoute(reportsRouter, 'get', '/trial-balance', { query: { startDate: `${Y}-02-30` } });
      expect(bad.status).toBe(400);
      const reversed = await callRoute(reportsRouter, 'get', '/trial-balance', { query: { startDate: `${Y}-04-01`, endDate: `${Y}-03-31` } });
      expect(reversed.status).toBe(400);
      expect(reversed.body).toMatchObject({ code: 'REPORT_RANGE_INVALID' });
    });
  });

  it('volume: 5,000 ledger rows in May give the summed row and unchanged balance', async () => {
    await inRollback(async (tx, w) => {
      const { cash, revenue } = w.accounts;
      const MAY = { startDate: `${Y}-05-01`, endDate: `${Y}-05-31` };
      const before = await trialBalance(MAY);
      const total = await postVolume(tx, w, { firstDay: MAY.startDate, journals: 25, pairs: 100, debitId: cash.id, creditId: revenue.id });
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: { in: [cash.id, revenue.id] }, isCancelled: false } })).toBe(5000);

      const after = await trialBalance(MAY);
      expect(money(rowOf(after, cash.id)!.debit)).toBe(total.toFixed(2));
      expect(money(rowOf(after, cash.id)!.closingDebit)).toBe(total.toFixed(2));
      expect(money(rowOf(after, revenue.id)!.closingCredit)).toBe(total.toFixed(2));
      const delta = totalsDelta(before.totals, after.totals);
      expectDeltaBalanced(delta);
      expect(delta).toMatchObject({ debit: total.toFixed(2), credit: total.toFixed(2) });
      expect(after.balanced).toBe(before.balanced);
    });
  }, VOLUME_TIMEOUT);
});
