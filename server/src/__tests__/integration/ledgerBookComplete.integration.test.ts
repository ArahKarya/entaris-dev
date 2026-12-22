/**
 * Integration test: ledger detail and ledger book from the opening balance, with paging (PR-9.L2,
 * E2-R17, G-46, G-47, G-68), fixture year 2405, through GET /reports/ledger-detail and
 * GET /reports/ledger-book (what the drawer, the book page and AIRA read).
 *
 * Everything runs in a rollback transaction on fixture leaves (reportFixture). The book lists every
 * account of the database with a balance, so it is walked page by page and only the fixture accounts
 * are compared.
 * - acceptance E2-R17: Kas opening 500 jt, March DR 100 jt CR 90 jt -> the drawer ends at 510 jt;
 * - COGS 30 jt on an account that became group '5' lists, flagged; an inactive account with only an
 *   opening balance lists, flagged; a voided journal is ignored;
 * - 1,200 lines = 3 detail pages of 500 without a repeated or missing line; the book truncates the
 *   account and its nextCursor continues in the detail;
 * - invalid dates, cursors and limits -> 400;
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
import type { AccountLedgerOut, LedgerBookOut } from '../../services/reports/ledgerBook';
import { assertReportsAgree, createReportWorld, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2405;
const JT = 1_000_000;
const MARCH = { startDate: `${Y}-03-01`, endDate: `${Y}-03-31` };
/** The paging and volume tests post thousands of rows through postJournal. */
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

async function detail(query: Record<string, string>): Promise<AccountLedgerOut> {
  const r = await callRoute(reportsRouter, 'get', '/ledger-detail', { query });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as AccountLedgerOut;
}

/** Every detail page of an account, following nextCursor. */
async function allDetailPages(query: Record<string, string>): Promise<AccountLedgerOut[]> {
  const pages: AccountLedgerOut[] = [];
  let cursor: string | null = null;
  do {
    const p = await detail(cursor ? { ...query, cursor } : query);
    pages.push(p);
    cursor = p.nextCursor;
  } while (cursor && pages.length < 100);
  return pages;
}

/** The whole book, page by page; fails on an account listed twice. */
async function wholeBook(query: Record<string, string>): Promise<Map<string, AccountLedgerOut>> {
  const seen = new Map<string, AccountLedgerOut>();
  let accountCursor: string | null = null;
  let pages = 0;
  do {
    const r = await callRoute(reportsRouter, 'get', '/ledger-book', { query: accountCursor ? { ...query, accountCursor } : query });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const body = r.body as LedgerBookOut;
    for (const a of body.accounts) {
      expect(seen.has(a.accountId), `account ${a.accountNumber} on two pages`).toBe(false);
      seen.set(a.accountId, a);
    }
    expect(body.truncated).toBe(body.nextAccountCursor !== null);
    accountCursor = body.nextAccountCursor;
    pages += 1;
  } while (accountCursor && pages < 500);
  return seen;
}

const money = (n: Decimal.Value) => new Decimal(n).toFixed(2);

d('ledger detail and ledger book from the opening balance (year 2405)', () => {
  it('Kas opening 500 jt, March DR 100 / CR 90 -> ends at 510 jt; group 5 COGS and an inactive balance listed', async () => {
    await inRollback(async (tx, w) => {
      const { cash, capital, revenue, expense, receivable } = w.accounts;
      await postReportJournal(tx, w, { at: `${Y}-01-02`, sourceType: 'OPENING', lines: [{ accountId: cash.id, debit: 500 * JT }, { accountId: capital.id, credit: 500 * JT }] });
      // An account with only an opening balance, deactivated afterwards.
      await postReportJournal(tx, w, { at: `${Y}-01-05`, lines: [{ accountId: receivable.id, debit: 70 * JT }, { accountId: revenue.id, credit: 70 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-10`, lines: [{ accountId: cash.id, debit: 100 * JT }, { accountId: revenue.id, credit: 100 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-20`, lines: [{ accountId: expense.id, debit: 60 * JT }, { accountId: cash.id, credit: 60 * JT }] });
      const voided = await postReportJournal(tx, w, { at: `${Y}-03-15`, lines: [{ accountId: cash.id, debit: 40 * JT }, { accountId: revenue.id, credit: 40 * JT }] });
      expect(await voidJournalByIdInTx(tx, voided.journal.id)).toBe(true);
      // Legacy COGS on an account that is now group '5': the guard refuses group postings today, so
      // post on the leaf and convert afterwards.
      const cogsGroup = await tx.account.create({ data: { name: 'IT-LB Beban Pokok (grup)', accountNumber: `IT-LB-5-${Date.now()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      await postReportJournal(tx, w, { at: `${Y}-03-25`, lines: [{ accountId: cogsGroup.id, debit: 30 * JT }, { accountId: cash.id, credit: 30 * JT }] });
      await tx.account.update({ where: { id: cogsGroup.id }, data: { isGroup: true } });
      await tx.account.update({ where: { id: receivable.id }, data: { isActive: false } });

      // The drawer: opening, the March lines with a running balance from it, closing 510 jt.
      const drawer = await detail({ accountId: cash.id, ...MARCH });
      expect(drawer).toMatchObject({
        accountId: cash.id, openingBalance: 500 * JT, pageOpeningBalance: 500 * JT, totalDebit: 100 * JT, totalCredit: 90 * JT,
        closingBalance: 510 * JT, truncated: false, nextCursor: null, isGroup: false, isActive: true,
      });
      expect(drawer.entries.map((e) => [e.day, e.debit, e.credit, e.runningBalance])).toEqual([
        [`${Y}-03-10`, 100 * JT, 0, 600 * JT],
        [`${Y}-03-20`, 0, 60 * JT, 540 * JT],
        [`${Y}-03-25`, 0, 30 * JT, 510 * JT],
      ]);
      expect(drawer.entries[0]).toMatchObject({ referenceType: 'JournalEntry', sourceType: 'MANUAL' });
      expect(drawer.entries[0].entryNumber).toBeTruthy();

      // Without startDate the running balance starts at 0 and reaches the same closing.
      const all = await detail({ accountId: cash.id, endDate: MARCH.endDate });
      expect(all).toMatchObject({ openingBalance: 0, totalDebit: 600 * JT, totalCredit: 90 * JT, closingBalance: 510 * JT });
      expect(all.entries[0].runningBalance).toBe(500 * JT);

      // The book: the same Kas, the group and the inactive account, flagged.
      const book = await wholeBook(MARCH);
      expect(book.get(cash.id)).toMatchObject({ openingBalance: 500 * JT, closingBalance: 510 * JT, totalDebit: 100 * JT, totalCredit: 90 * JT });
      expect(book.get(cash.id)!.entries.map((e) => e.runningBalance)).toEqual([600 * JT, 540 * JT, 510 * JT]);
      expect(book.get(cogsGroup.id)).toMatchObject({ isGroup: true, openingBalance: 0, totalDebit: 30 * JT, closingBalance: 30 * JT });
      expect(book.get(receivable.id)).toMatchObject({ isActive: false, openingBalance: 70 * JT, entries: [], closingBalance: 70 * JT });
      expect(book.get(capital.id)).toMatchObject({ openingBalance: 500 * JT, entries: [], closingBalance: 500 * JT });
      // Revenue is a credit-normal account; an account without balance or movement is absent.
      expect(book.get(revenue.id)).toMatchObject({ openingBalance: 70 * JT, totalCredit: 100 * JT, closingBalance: 170 * JT });
      expect(book.has(w.accounts.payable.id)).toBe(false);
    });
  });

  it('pages 1,200 lines as 3 detail pages without a repeated or missing line; the book truncates and hands over', async () => {
    await inRollback(async (tx, w) => {
      const { cash, revenue } = w.accounts;
      const APRIL = { startDate: `${Y}-04-01`, endDate: `${Y}-04-30` };
      await postReportJournal(tx, w, { at: `${Y}-03-31`, lines: [{ accountId: cash.id, debit: 1000 }, { accountId: revenue.id, credit: 1000 }] });
      const total = await postVolume(tx, w, { firstDay: APRIL.startDate, journals: 12, pairs: 100, debitId: cash.id, creditId: revenue.id });

      const pages = await allDetailPages({ accountId: cash.id, ...APRIL });
      expect(pages.map((p) => p.entries.length)).toEqual([500, 500, 200]);
      expect(pages.map((p) => p.truncated)).toEqual([true, true, false]);
      const ids = pages.flatMap((p) => p.entries.map((e) => e.id));
      expect(new Set(ids).size).toBe(1200);
      const inDb = await tx.accountingLedgerEntry.findMany({
        where: { accountId: cash.id, isCancelled: false, date: { gte: new Date(`${APRIL.startDate}T00:00:00+07:00`) } },
        select: { id: true },
      });
      expect(new Set(ids)).toEqual(new Set(inDb.map((r) => r.id)));
      // The running balance continues across pages from the opening; every page carries the range totals.
      for (const [i, p] of pages.entries()) {
        const prev = i === 0 ? new Decimal(1000) : new Decimal(pages[i - 1].entries.at(-1)!.runningBalance);
        expect(money(p.pageOpeningBalance), `page ${i + 1}`).toBe(money(prev));
        expect(money(p.openingBalance)).toBe(money(1000));
        expect(money(p.totalDebit)).toBe(total.toFixed(2));
      }
      expect(money(pages[2].entries.at(-1)!.runningBalance)).toBe(total.add(1000).toFixed(2));
      expect(money(pages[0].closingBalance)).toBe(total.add(1000).toFixed(2));

      // The book shows the first lineLimit lines, the whole-range totals, and a cursor the detail continues.
      const book = await wholeBook({ ...APRIL, lineLimit: '500', accountLimit: '200' });
      const inBook = book.get(cash.id)!;
      expect(inBook).toMatchObject({ truncated: true, openingBalance: 1000 });
      expect(inBook.entries.map((e) => e.id)).toEqual(pages[0].entries.map((e) => e.id));
      expect(money(inBook.totalDebit)).toBe(total.toFixed(2));
      const next = await detail({ accountId: cash.id, ...APRIL, cursor: inBook.nextCursor! });
      expect(next.entries.map((e) => e.id)).toEqual(pages[1].entries.map((e) => e.id));
    });
  }, VOLUME_TIMEOUT);

  it('answers 400 on invalid dates, cursors and limits, 404 on an unknown account', async () => {
    await inRollback(async (_tx, w) => {
      const { cash } = w.accounts;
      const cases: Array<[string, Record<string, string>, string?]> = [
        ['/ledger-detail', { accountId: cash.id, startDate: `${Y}-02-30` }],
        ['/ledger-detail', { accountId: cash.id, startDate: `${Y}-04-01`, endDate: `${Y}-03-31` }, 'REPORT_RANGE_INVALID'],
        ['/ledger-detail', { accountId: cash.id, cursor: 'not-a-cursor' }, 'LEDGER_CURSOR_INVALID'],
        ['/ledger-detail', { accountId: cash.id, limit: '0' }, 'LEDGER_LIMIT_INVALID'],
        ['/ledger-detail', { accountId: cash.id, limit: '5001' }, 'LEDGER_LIMIT_INVALID'],
        ['/ledger-detail', {}],
        ['/ledger-book', { endDate: `${Y}-13-01` }],
        ['/ledger-book', { startDate: `${Y}-04-01`, endDate: `${Y}-03-31` }, 'REPORT_RANGE_INVALID'],
        ['/ledger-book', { accountCursor: 'bm90LWpzb24' }, 'LEDGER_CURSOR_INVALID'],
        ['/ledger-book', { accountLimit: '201' }, 'LEDGER_LIMIT_INVALID'],
        ['/ledger-book', { lineLimit: 'abc' }, 'LEDGER_LIMIT_INVALID'],
      ];
      for (const [path, query, code] of cases) {
        const r = await callRoute(reportsRouter, 'get', path, { query });
        expect(r.status, `${path} ${JSON.stringify(query)}`).toBe(400);
        if (code) expect(r.body).toMatchObject({ code });
      }
      const missing = await callRoute(reportsRouter, 'get', '/ledger-detail', { query: { accountId: '00000000-0000-0000-0000-000000000000' } });
      expect(missing.status).toBe(404);
    });
  });

  it('volume: 5,000 ledger rows in May give the summed closing on both accounts', async () => {
    await inRollback(async (tx, w) => {
      const { cash, revenue } = w.accounts;
      const MAY = { startDate: `${Y}-05-01`, endDate: `${Y}-05-31` };
      const total = await postVolume(tx, w, { firstDay: MAY.startDate, journals: 25, pairs: 100, debitId: cash.id, creditId: revenue.id });
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: { in: [cash.id, revenue.id] }, isCancelled: false } })).toBe(5000);

      const cashPages = await allDetailPages({ accountId: cash.id, ...MAY, limit: '1000' });
      expect(cashPages.map((p) => p.entries.length)).toEqual([1000, 1000, 500]);
      expect(money(cashPages.at(-1)!.entries.at(-1)!.runningBalance)).toBe(total.toFixed(2));
      const book = await wholeBook(MAY);
      expect(book.get(cash.id)).toMatchObject({ truncated: true });
      expect(book.get(cash.id)!.entries).toHaveLength(200);
      expect(money(book.get(cash.id)!.closingBalance)).toBe(total.toFixed(2));
      expect(money(book.get(revenue.id)!.closingBalance)).toBe(total.toFixed(2));
      expect(money(book.get(revenue.id)!.totalCredit)).toBe(total.toFixed(2));
    });
  }, VOLUME_TIMEOUT);
});
