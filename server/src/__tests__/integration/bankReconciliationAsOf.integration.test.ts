/**
 * Bank reconciliation as of the statement date (E2-R21, plan step 9 PR-9.B1, owner decision #8),
 * fixture year 2414.
 * - acceptance: a 31 Jan statement of 200 jt made on 10 Feb after a 50 jt deposit on 3 Feb has a
 *   book balance of 200 jt; a 5 jt line on the 50 jt entry -> 400 RECON_AMOUNT_MISMATCH; the February
 *   entry is not offered and its exact 50 jt line -> 400 RECON_ENTRY_AFTER_STATEMENT; a 1 jt
 *   difference -> Complete 400 RECON_NOT_BALANCED; at 0.00 it completes;
 * - an entry matched in reconciliation A is not offered in B, and matching it there -> 409
 *   RECON_ENTRY_ALREADY_MATCHED; a backdated entry moves a Draft's book balance, not a Completed one;
 * - volume: 5,000 ledger rows, 2,500 on the cash account, paged without a duplicate or a gap;
 * - committed race: two matches of one entry at once -> one 200, one 409 (unique index).
 * Rollback transactions for all but the race, which commits its own rows and deletes them.
 * Every rollback test ends with assertReportsAgree.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));

// The rollback tests run handlers on the test transaction (routeHarness); the race runs them on a real
// client, each `$transaction` its own connection as in production.
vi.mock('../../lib/prisma', async () => {
  const { txPrismaProxy } = await import('../helpers/routeHarness');
  const rollback = txPrismaProxy(state) as unknown as Record<string, unknown>;
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        if (state.tx) return rollback[key];
        const client = state.client;
        if (!client) throw new Error('bankReconciliationAsOf test: no client');
        const value = (client as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
      },
    }),
  };
});

import reconciliationRouter from '../../routes/reconciliation';
import { systemAccounts } from '../../services/systemAccounts';
import { postJournal } from '../../services/ledger/postJournal';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { LEDGER_CURSOR_INVALID } from '../../services/ledger/ledgerQueries';
import {
  asMatchConflict, RECON_AMOUNT_MISMATCH, RECON_ENTRY_AFTER_STATEMENT, RECON_ENTRY_ALREADY_MATCHED, RECON_NOT_BALANCED,
} from '../../services/bankReconciliation';
import { createFiscalYear } from '../helpers/periodFixture';
import {
  assertReportsAgree, bankStatement, createReportWorld, mapWorldCash, postReportJournal, postVolume, type ReportWorld,
} from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2414;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
/** The volume test posts 5,000 rows through postJournal; the rollback transaction and the test get this long. */
const VOLUME_TIMEOUT = 300_000;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  state.tx = null;
  state.client = null;
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** A report world with its cash leaf mapped to CASH, the clock at `now` (WIB), all rolled back. */
async function inRollback(now: string, fn: (tx: Tx, w: ReportWorld) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createReportWorld(tx, Y);
        await mapWorldCash(tx, w);
        await fn(tx, w);
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: VOLUME_TIMEOUT });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

const money = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v).toFixed(2);
const str = (v: unknown) => money(String(v));

/** A cash movement of `amount` (+ in, - out) against capital; returns the cash ledger entry id. */
async function cashEntry(tx: Tx, w: ReportWorld, at: string, amount: number): Promise<string> {
  const { cash, capital } = w.accounts;
  const lines = amount >= 0
    ? [{ accountId: cash.id, debit: amount }, { accountId: capital.id, credit: amount }]
    : [{ accountId: capital.id, debit: -amount }, { accountId: cash.id, credit: -amount }];
  const posted = await postReportJournal(tx, w, { at, lines, narration: `IT-BR ${at} ${amount}` });
  const entry = await tx.accountingLedgerEntry.findFirstOrThrow({
    where: { referenceType: 'JournalEntry', referenceId: posted.journal.id, accountId: cash.id },
    select: { id: true },
  });
  return entry.id;
}

const get = (id: string, query: Record<string, string> = {}) => callRoute(reconciliationRouter, 'get', '/:id', { params: { id }, query });
const match = (id: string, itemId: string, ledgerEntryId: string) =>
  callRoute(reconciliationRouter, 'patch', '/:id/match', { params: { id }, body: { itemId, ledgerEntryId } });
const complete = (id: string) => callRoute(reconciliationRouter, 'post', '/:id/complete', { params: { id } });
const addLines = (id: string, amounts: number[]) => callRoute(reconciliationRouter, 'post', '/:id/items', {
  params: { id }, body: { items: amounts.map((a) => ({ statementAmount: a })) },
});

/** The detail figures as strings, and the difference re-derived from them. */
function figures(body: Record<string, any>) {
  const derived = new Prisma.Decimal(String(body.statementBalance))
    .sub(new Prisma.Decimal(String(body.bookBalance)).add(String(body.unmatchedStatement.total)).sub(String(body.outstandingBook.total)));
  return {
    bookBalance: str(body.bookBalance),
    outstanding: [body.outstandingBook.count, str(body.outstandingBook.total)],
    unmatchedStatement: [body.unmatchedStatement.count, str(body.unmatchedStatement.total)],
    difference: str(body.difference),
    derived: derived.toFixed(2),
  };
}

d('bank reconciliation as of the statement date (E2-R21)', () => {
  it('acceptance: book balance as of 31 Jan, exact amounts, entries after the statement refused, Complete only at 0.00', async () => {
    await inRollback(`${Y}-02-10T12:00:00+07:00`, async (tx, w) => {
      const jan = await cashEntry(tx, w, day('01-05'), 200 * JT);
      const feb = await cashEntry(tx, w, day('02-03'), 50 * JT);

      const trial = await bankStatement(w, { day: day('01-31'), balance: 200 * JT, lines: [{ amount: 5 * JT }, { amount: 50 * JT }] });
      expect(str(trial.bookBalance)).toBe(money(200 * JT));

      const wrongAmount = await match(trial.id, trial.itemIds[0], feb);
      expect([wrongAmount.status, wrongAmount.body.code]).toEqual([400, RECON_AMOUNT_MISMATCH]);
      const wrongOnJan = await match(trial.id, trial.itemIds[0], jan);
      expect([wrongOnJan.status, wrongOnJan.body.code]).toEqual([400, RECON_AMOUNT_MISMATCH]);
      const afterStatement = await match(trial.id, trial.itemIds[1], feb);
      expect([afterStatement.status, afterStatement.body.code]).toEqual([400, RECON_ENTRY_AFTER_STATEMENT]);

      const detail = await get(trial.id);
      expect(detail.status).toBe(200);
      expect(detail.body.statementDay).toBe(day('01-31'));
      expect(detail.body.unmatchedLedgerEntries.map((e: { id: string }) => e.id)).toEqual([jan]);
      expect(figures(detail.body)).toEqual({
        bookBalance: money(200 * JT),
        outstanding: [1, money(200 * JT)],
        unmatchedStatement: [2, money(55 * JT)],
        difference: money(145 * JT),
        derived: money(145 * JT),
      });
      expect(str(detail.body.account.balance)).toBe(money(250 * JT));
      expect((await callRoute(reconciliationRouter, 'delete', '/:id', { params: { id: trial.id } })).status).toBe(200);

      const off = await bankStatement(w, { day: day('01-31'), balance: 201 * JT, lines: [{ amount: 200 * JT }] });
      expect((await match(off.id, off.itemIds[0], jan)).status).toBe(200);
      expect(figures((await get(off.id)).body).difference).toBe(money(JT));
      const notBalanced = await complete(off.id);
      expect([notBalanced.status, notBalanced.body.code]).toEqual([400, RECON_NOT_BALANCED]);

      // The bank's 1 jt interest, not in the book yet: an unmatched statement line closes the gap.
      expect((await addLines(off.id, [JT])).status).toBe(201);
      expect(figures((await get(off.id)).body).difference).toBe(money(0));
      const done = await complete(off.id);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect([done.body.status, str(done.body.bookBalance)]).toEqual(['Completed', money(200 * JT)]);

      await assertReportsAgree(tx, { day: day('02-28'), fyStart: w.fy.startDay });
    });
  }, VOLUME_TIMEOUT);

  it('an entry matched in A is not offered in B (409 there); a backdated entry moves a Draft, not a Completed one', async () => {
    await inRollback(`${Y}-03-05T12:00:00+07:00`, async (tx, w) => {
      const jan = await cashEntry(tx, w, day('01-05'), 200 * JT);
      const feb = await cashEntry(tx, w, day('02-03'), 50 * JT);

      const a = await bankStatement(w, { day: day('01-31'), balance: 200 * JT, lines: [{ amount: 200 * JT }] });
      expect((await match(a.id, a.itemIds[0], jan)).status).toBe(200);
      expect((await complete(a.id)).status).toBe(200);

      const b = await bankStatement(w, { day: day('02-28'), balance: 250 * JT, lines: [{ amount: 200 * JT }, { amount: 50 * JT }] });
      expect(str(b.bookBalance)).toBe(money(250 * JT));
      const offered = await get(b.id);
      expect(offered.body.unmatchedLedgerEntries.map((e: { id: string }) => e.id)).toEqual([feb]);
      const taken = await match(b.id, b.itemIds[0], jan);
      expect([taken.status, taken.body.code]).toEqual([409, RECON_ENTRY_ALREADY_MATCHED]);
      // Past the check (a race), the unique index refuses the second match and maps to the same 409.
      await tx.$executeRawUnsafe('SAVEPOINT second_match');
      const second = await tx.bankReconciliationItem.create({ data: { reconciliationId: b.id, ledgerEntryId: jan, isMatched: true, statementAmount: 200 * JT } })
        .then(() => null, (e: unknown) => e);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT second_match');
      expect(second).not.toBeNull();
      expect((asMatchConflict(second) as { code?: string; status?: number })).toMatchObject({ code: RECON_ENTRY_ALREADY_MATCHED, status: 409 });

      const late = await cashEntry(tx, w, day('01-20'), 3 * JT);
      const completed = await get(a.id);
      expect([str(completed.body.bookBalance), completed.body.difference, completed.body.outstandingBook]).toEqual([money(200 * JT), null, null]);
      expect(completed.body.unmatchedLedgerEntries.map((e: { id: string }) => e.id)).toEqual([late]);
      const draft = figures((await get(b.id)).body);
      expect(draft).toMatchObject({ bookBalance: money(253 * JT), outstanding: [2, money(53 * JT)], unmatchedStatement: [2, money(250 * JT)] });
      expect(draft.difference).toBe(draft.derived);

      const list = await callRoute(reconciliationRouter, 'get', '/', { query: { accountId: w.accounts.cash.id, sort: 'statementDate' } });
      expect(list.status).toBe(200);
      expect(list.body.data.map((r: Record<string, any>) => [r.status, str(r.bookBalance), str(r.account.balance), r.matchedCount]))
        .toEqual([['Completed', money(200 * JT), money(253 * JT), 1], ['Draft', money(253 * JT), money(253 * JT), 0]]);

      expect((await match(b.id, b.itemIds[1], feb)).status).toBe(200);
      expect(figures((await get(b.id)).body).outstanding).toEqual([1, money(3 * JT)]);
      const undo = await callRoute(reconciliationRouter, 'patch', '/:id/unmatch', { params: { id: b.id }, body: { itemId: b.itemIds[1] } });
      expect(undo.status).toBe(200);
      expect(figures((await get(b.id)).body).outstanding).toEqual([2, money(53 * JT)]);

      await assertReportsAgree(tx, { day: day('03-05'), fyStart: w.fy.startDay });
    });
  }, VOLUME_TIMEOUT);

  it('volume: 5,000 ledger rows; the outstanding entries page without a duplicate or a gap', async () => {
    await inRollback(`${Y}-07-01T12:00:00+07:00`, async (tx, w) => {
      const { cash, revenue } = w.accounts;
      const total = await postVolume(tx, w, { firstDay: day('03-01'), journals: 25, pairs: 100, debitId: cash.id, creditId: revenue.id });
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: { in: [cash.id, revenue.id] }, isCancelled: false } })).toBe(5000);
      const rec = await bankStatement(w, { day: day('06-30'), balance: total.toString() });
      expect(str(rec.bookBalance)).toBe(money(total.toString()));

      const first = await get(rec.id);
      expect([first.body.unmatchedLedgerEntries.length, first.body.unmatchedTruncated]).toEqual([200, true]);
      expect(figures(first.body)).toMatchObject({ outstanding: [2500, money(total.toString())], difference: money(total.toString()) });

      const seen = new Set<string>();
      let net = new Prisma.Decimal(0);
      let cursor: string | null = null;
      const truncated: boolean[] = [];
      do {
        const page: Awaited<ReturnType<typeof get>> = await get(rec.id, cursor ? { cursor, limit: '1000' } : { limit: '1000' });
        expect(page.status).toBe(200);
        for (const e of page.body.unmatchedLedgerEntries as Array<{ id: string; debit: unknown; credit: unknown }>) {
          seen.add(e.id);
          net = net.add(String(e.debit)).sub(String(e.credit));
        }
        truncated.push(page.body.unmatchedTruncated);
        cursor = page.body.unmatchedNextCursor;
      } while (cursor);
      expect(truncated).toEqual([true, true, false]);
      expect([seen.size, net.toFixed(2)]).toEqual([2500, money(total.toString())]);

      const bad = await get(rec.id, { cursor: 'not-a-cursor' });
      expect([bad.status, bad.body.code]).toEqual([400, LEDGER_CURSOR_INVALID]);

      await assertReportsAgree(tx, { day: day('06-30'), fyStart: w.fy.startDay });
    });
  }, VOLUME_TIMEOUT);
});

d('bank reconciliation match race (committed rows)', () => {
  it('two matches of one entry at once: one 200, one 409 RECON_ENTRY_ALREADY_MATCHED', async () => {
    state.client = prisma;
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
    const fy = await createFiscalYear(prisma as unknown as Tx, { year: Y });
    const account = (rootType: 'ASSET' | 'EQUITY', name: string) => prisma.account.create({
      data: { name: `IT-BR ${name} ${Y}`, accountNumber: `IT-BR-${tag()}`, accountType: rootType, rootType },
    });
    const cash = await account('ASSET', 'Bank');
    const capital = await account('EQUITY', 'Modal');
    const recIds: string[] = [];
    try {
      const posted = await prisma.$transaction((tx) => postJournal(tx, {
        date: new Date(`${Y}-04-10T10:00:00.000+07:00`),
        narration: `IT-BR race ${Y}`,
        lines: [
          { accountId: cash.id, debit: '10000000.00', credit: '0.00', partyId: null },
          { accountId: capital.id, debit: '0.00', credit: '10000000.00', partyId: null },
        ],
        sourceType: 'MANUAL',
        createdBy: user.id,
        accountRule: manualJournalRule(true),
        partyRule: 'off',
      }));
      const entry = await prisma.accountingLedgerEntry.findFirstOrThrow({
        where: { referenceType: 'JournalEntry', referenceId: posted.journal.id, accountId: cash.id },
      });
      const statement = () => prisma.bankReconciliation.create({
        data: {
          accountId: cash.id, statementDate: new Date(`${Y}-04-30`), statementBalance: 10 * JT, bookBalance: 10 * JT, createdBy: user.id,
          items: { create: [{ statementAmount: 10 * JT, statementDesc: 'IT-BR setoran' }] },
        },
        include: { items: true },
      });
      const a = await statement();
      const b = await statement();
      recIds.push(a.id, b.id);

      const results = await Promise.all([match(a.id, a.items[0].id, entry.id), match(b.id, b.items[0].id, entry.id)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body.code).toBe(RECON_ENTRY_ALREADY_MATCHED);
      expect(await prisma.bankReconciliationItem.count({ where: { ledgerEntryId: entry.id, isMatched: true } })).toBe(1);
    } finally {
      await prisma.bankReconciliation.deleteMany({ where: { id: { in: recIds } } });
      await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.account.deleteMany({ where: { id: { in: [cash.id, capital.id] } } });
      await prisma.fiscalYear.delete({ where: { id: fy.id } });
      state.client = null;
    }
  }, 120_000);
});
