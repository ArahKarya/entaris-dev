/**
 * Integration test: the one ledger query module (plan step 9 §2.2, PR-9.F1), fixture year 2402.
 *
 * Everything runs in a rollback transaction on fixture leaves (reportFixture), so each figure is
 * compared absolutely for those accounts and parties, and against a manual sum of their ledger rows:
 * - opening / movement / closing per account (Kas opening 500, March DR 100 + 7 CR 90 -> 517);
 * - a voided journal is ignored; excludeSourceTypes ['OPENING'] drops the opening journal;
 *   ['FY_CLOSE'] drops close journals by the closeJournals rule, an untagged CLOSE- journal too;
 * - the WIB day boundary: a row at 23:30 WIB on 31 March counts on 31 March, 00:00 WIB 1 April not;
 * - per party balances of an account, rows without a party under null, signed by root type, one
 *   side per call (receivable and payable together are refused);
 * - inDocumentsTouching (9.K1) and excludeDocumentsOnlyOn (9.D2), apart and together, on a receipt, a
 *   transfer between two cash accounts and a journal without cash;
 * - ledgerLines pages 2,500 rows of 5,000 (volume) without a duplicate or a gap, running balance
 *   ending on the closing balance.
 * Every test ends with assertReportsAgree.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { accountBalancesAsOf, accountMovements, accountTrial, ledgerLines, partyBalancesAsOf, type LedgerFilter } from '../../services/ledger/ledgerQueries';
import { assertReportsAgree, createReportWorld, leaf, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2402;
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

const dec = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const s = (v: Prisma.Decimal | undefined) => (v ?? dec(0)).toFixed(2);

/** Manual sum of the active ledger rows of one account in [gte, lt): debit, credit. */
async function manualSums(tx: Tx, accountId: string, where: Prisma.AccountingLedgerEntryWhereInput['date'] = {}) {
  const rows = await tx.accountingLedgerEntry.findMany({ where: { accountId, isCancelled: false, date: where }, select: { debit: true, credit: true } });
  return rows.reduce((acc, r) => ({ debit: acc.debit.add(r.debit), credit: acc.credit.add(r.credit) }), { debit: dec(0), credit: dec(0) });
}

const wib = (iso: string) => new Date(`${iso}+07:00`);
const MARCH = { start: `${Y}-03-01`, end: `${Y}-03-31` };

/** Kas: opening 500 jt (OPENING, 2 Jan), March DR 100 jt, CR 90 jt, DR 7 jt at 23:30 WIB 31 Mar, DR 3 jt at 00:00 WIB 1 Apr, and a voided DR 40 jt. */
async function cashBook(tx: Tx, w: ReportWorld) {
  const { cash, capital, revenue, expense } = w.accounts;
  await postReportJournal(tx, w, { at: `${Y}-01-02`, sourceType: 'OPENING', lines: [{ accountId: cash.id, debit: 500 * JT }, { accountId: capital.id, credit: 500 * JT }] });
  await postReportJournal(tx, w, { at: `${Y}-03-10`, lines: [{ accountId: cash.id, debit: 100 * JT }, { accountId: revenue.id, credit: 100 * JT }] });
  await postReportJournal(tx, w, { at: `${Y}-03-20`, lines: [{ accountId: expense.id, debit: 90 * JT }, { accountId: cash.id, credit: 90 * JT }] });
  await postReportJournal(tx, w, { at: wib(`${Y}-03-31T23:30:00.000`), lines: [{ accountId: cash.id, debit: 7 * JT }, { accountId: revenue.id, credit: 7 * JT }] });
  await postReportJournal(tx, w, { at: wib(`${Y}-04-01T00:00:00.000`), lines: [{ accountId: cash.id, debit: 3 * JT }, { accountId: revenue.id, credit: 3 * JT }] });
  const voided = await postReportJournal(tx, w, { at: `${Y}-03-15`, lines: [{ accountId: cash.id, debit: 40 * JT }, { accountId: revenue.id, credit: 40 * JT }] });
  expect(await voidJournalByIdInTx(tx, voided.journal.id)).toBe(true);
}

d('ledgerQueries (year 2402)', () => {
  it('opening, movement and closing per account equal the ledger rows; voided rows ignored; WIB day boundary', async () => {
    await inRollback(async (tx, w) => {
      await cashBook(tx, w);
      const { cash, capital, revenue, expense } = w.accounts;
      const ids = [cash.id, capital.id, revenue.id, expense.id];

      const trial = await accountTrial(tx, MARCH, { accountIds: ids });
      const kas = trial.get(cash.id)!;
      expect([s(kas.opening.balance), s(kas.debit), s(kas.credit), s(kas.closing.balance)])
        .toEqual([s(dec(500 * JT)), s(dec(107 * JT)), s(dec(90 * JT)), s(dec(517 * JT))]);
      expect(s(kas.closing.debit)).toBe(s(dec(607 * JT)));
      expect(s(trial.get(revenue.id)!.closing.balance)).toBe(s(dec(107 * JT)));
      expect(s(trial.get(expense.id)!.closing.balance)).toBe(s(dec(90 * JT)));
      expect(s(trial.get(capital.id)!.opening.balance)).toBe(s(dec(500 * JT)));

      // Manual sums of the same rows.
      const lt = wib(`${Y}-04-01T00:00:00.000`);
      const gte = wib(`${Y}-03-01T00:00:00.000`);
      const before = await manualSums(tx, cash.id, { lt: gte });
      const inside = await manualSums(tx, cash.id, { gte, lt });
      expect(s(kas.opening.debit)).toBe(s(before.debit));
      expect([s(kas.debit), s(kas.credit)]).toEqual([s(inside.debit), s(inside.credit)]);

      const moves = await accountMovements(tx, MARCH, { accountIds: ids });
      expect([s(moves.get(cash.id)?.debit), s(moves.get(cash.id)?.credit)]).toEqual([s(inside.debit), s(inside.credit)]);

      const asOf31 = await accountBalancesAsOf(tx, `${Y}-03-31`, { accountIds: ids });
      const asOf1 = await accountBalancesAsOf(tx, `${Y}-04-01`, { accountIds: ids });
      expect(s(asOf31.get(cash.id)?.balance)).toBe(s(dec(517 * JT)));
      expect(s(asOf1.get(cash.id)?.balance)).toBe(s(dec(520 * JT)));
      expect(s((await accountBalancesAsOf(tx, `${Y}-03-30`, { accountIds: [cash.id] })).get(cash.id)?.balance)).toBe(s(dec(510 * JT)));

      // Without the opening journal: Kas starts at 0 and Modal disappears.
      const noOpening = await accountTrial(tx, MARCH, { accountIds: ids, excludeSourceTypes: ['OPENING'] });
      expect(s(noOpening.get(cash.id)!.opening.balance)).toBe(s(dec(0)));
      expect(s(noOpening.get(cash.id)!.closing.balance)).toBe(s(dec(17 * JT)));
      expect(noOpening.has(capital.id)).toBe(false);
      expect(s((await accountBalancesAsOf(tx, `${Y}-12-31`, { accountIds: [cash.id], excludeSourceTypes: ['OPENING', 'FY_CLOSE'] })).get(cash.id)?.balance))
        .toBe(s(dec(20 * JT)));

      // A close journal the source backfill left untagged (CLOSE-<year>, source NULL) is dropped by
      // FY_CLOSE like a tagged one (closeJournals.ts); dropping OPENING alone keeps it.
      const close = await postReportJournal(tx, w, { at: `${Y}-12-31`, lines: [{ accountId: cash.id, debit: 11 * JT }, { accountId: capital.id, credit: 11 * JT }] });
      await tx.journalEntry.update({ where: { id: close.journal.id }, data: { entryNumber: `CLOSE-${Y}-IT${Date.now()}`, sourceType: null } });
      const kasYearEnd = async (excludeSourceTypes: Array<'OPENING' | 'FY_CLOSE'>) =>
        s((await accountBalancesAsOf(tx, `${Y}-12-31`, { accountIds: [cash.id], excludeSourceTypes })).get(cash.id)?.balance);
      expect(await kasYearEnd(['OPENING'])).toBe(s(dec(31 * JT)));
      expect(await kasYearEnd(['FY_CLOSE'])).toBe(s(dec(520 * JT)));
      expect(await kasYearEnd(['OPENING', 'FY_CLOSE'])).toBe(s(dec(20 * JT)));

      // An empty filter list matches nothing.
      expect((await accountBalancesAsOf(tx, `${Y}-12-31`, { accountIds: [] })).size).toBe(0);

      // The lines of March: four rows, the 23:30 WIB one on 31 March, nothing voided.
      const page = await ledgerLines(tx, cash.id, MARCH, { limit: 50 });
      expect(page.lines.map((l) => [l.day, s(l.debit), s(l.credit), s(l.balance)])).toEqual([
        [`${Y}-03-10`, s(dec(100 * JT)), s(dec(0)), s(dec(600 * JT))],
        [`${Y}-03-20`, s(dec(0)), s(dec(90 * JT)), s(dec(510 * JT))],
        [`${Y}-03-31`, s(dec(7 * JT)), s(dec(0)), s(dec(517 * JT))],
      ]);
      expect([s(page.opening), s(page.closing), page.truncated, page.nextCursor]).toEqual([s(dec(500 * JT)), s(dec(517 * JT)), false, null]);
      expect(page.lines.every((l) => l.sourceType === 'MANUAL' && l.entryNumber)).toBe(true);
    });
  });

  it('per party balances of an account match the ledger rows, signed by root type, partyless rows under null', async () => {
    await inRollback(async (tx, w) => {
      const { receivable, payable, revenue, expense, cash } = w.accounts;
      const c = w.customer.id;
      const sp = w.supplier.id;
      await postReportJournal(tx, w, { at: `${Y}-02-01`, lines: [{ accountId: receivable.id, debit: 1000, partyId: c }, { accountId: revenue.id, credit: 1000 }] });
      await postReportJournal(tx, w, { at: `${Y}-02-05`, lines: [{ accountId: cash.id, debit: 300 }, { accountId: receivable.id, credit: 300, partyId: c }] });
      await postReportJournal(tx, w, { at: `${Y}-02-06`, lines: [{ accountId: receivable.id, debit: 50 }, { accountId: revenue.id, credit: 50 }] });
      await postReportJournal(tx, w, { at: `${Y}-02-07`, lines: [{ accountId: expense.id, debit: 250 }, { accountId: payable.id, credit: 250, partyId: sp }] });
      await postReportJournal(tx, w, { at: `${Y}-03-01`, lines: [{ accountId: receivable.id, debit: 70, partyId: c }, { accountId: revenue.id, credit: 70 }] });

      const feb = await partyBalancesAsOf(tx, `${Y}-02-28`, [receivable.id]);
      const febAp = await partyBalancesAsOf(tx, `${Y}-02-28`, [payable.id]);
      expect(s(feb.get(c))).toBe('700.00');
      expect(s(feb.get(null))).toBe('50.00');
      expect(feb.has(sp)).toBe(false);
      expect([...febAp.entries()].map(([k, v]) => [k, s(v)])).toEqual([[sp, '250.00']]);
      // One side per call: a receivable and a payable in one sum is neither side nor the net.
      await expect(partyBalancesAsOf(tx, `${Y}-02-28`, [receivable.id, payable.id]))
        .rejects.toMatchObject({ code: 'LEDGER_PARTY_MIXED_ROOT_TYPES' });
      const rows = await tx.accountingLedgerEntry.findMany({
        where: { accountId: receivable.id, partyId: c, isCancelled: false, date: { lt: wib(`${Y}-03-01T00:00:00.000`) } },
      });
      expect(s(feb.get(c))).toBe(s(rows.reduce((acc, r) => acc.add(r.debit).sub(r.credit), dec(0))));

      expect(s((await partyBalancesAsOf(tx, `${Y}-03-01`, [receivable.id])).get(c))).toBe('770.00');
      const onlyCustomer = await partyBalancesAsOf(tx, `${Y}-03-31`, [receivable.id], { partyIds: [c] });
      expect([...onlyCustomer.keys()]).toEqual([c]);
      expect((await partyBalancesAsOf(tx, `${Y}-03-31`, [])).size).toBe(0);
    });
  });

  it('document filters: journals touching cash, without the journals that only move money between cash accounts', async () => {
    await inRollback(async (tx, w) => {
      const { cash, revenue, expense, payable } = w.accounts;
      const bank = await leaf(tx, 'BANK-2', 'ASSET', 'CURRENT_ASSET', 'CASH');
      await postReportJournal(tx, w, { at: `${Y}-03-05`, lines: [{ accountId: cash.id, debit: 900 }, { accountId: expense.id, debit: 100 }, { accountId: revenue.id, credit: 1000 }] });
      await postReportJournal(tx, w, { at: `${Y}-03-06`, lines: [{ accountId: bank.id, debit: 400 }, { accountId: cash.id, credit: 400 }] });
      await postReportJournal(tx, w, { at: `${Y}-03-07`, lines: [{ accountId: expense.id, debit: 70 }, { accountId: payable.id, credit: 70 }] });

      const cashIds = [cash.id, bank.id];
      const labels = new Map([[cash.id, 'cash'], [bank.id, 'bank'], [revenue.id, 'revenue'], [expense.id, 'expense'], [payable.id, 'payable']]);
      const moved = async (f: LedgerFilter) => Object.fromEntries([...(await accountMovements(tx, MARCH, f)).entries()]
        .filter(([id]) => labels.has(id)).map(([id, m]) => [labels.get(id)!, [s(m.debit), s(m.credit)]]));

      expect(await moved({ inDocumentsTouching: [cashIds] })).toEqual({
        cash: ['900.00', '400.00'], bank: ['400.00', '0.00'], revenue: ['0.00', '1000.00'], expense: ['100.00', '0.00'],
      });
      expect(await moved({ accountIds: [...labels.keys()], excludeDocumentsOnlyOn: cashIds })).toEqual({
        cash: ['900.00', '0.00'], revenue: ['0.00', '1000.00'], expense: ['170.00', '0.00'], payable: ['0.00', '70.00'],
      });
      // Together: the receipt only, and its cash equals its counterpart lines.
      expect(await moved({ inDocumentsTouching: [cashIds], excludeDocumentsOnlyOn: cashIds })).toEqual({
        cash: ['900.00', '0.00'], revenue: ['0.00', '1000.00'], expense: ['100.00', '0.00'],
      });
    });
  });

  it('volume: 5,000 rows; trial equals the manual sums and ledgerLines pages without duplicates or gaps', async () => {
    await inRollback(async (tx, w) => {
      const { cash, revenue } = w.accounts;
      const total = await postVolume(tx, w, { firstDay: `${Y}-05-01`, journals: 25, pairs: 100, debitId: cash.id, creditId: revenue.id });
      const MAY = { start: `${Y}-05-01`, end: `${Y}-05-31` };
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: { in: [cash.id, revenue.id] }, isCancelled: false } })).toBe(5000);

      const trial = await accountTrial(tx, MAY, { accountIds: [cash.id, revenue.id] });
      const manual = await manualSums(tx, cash.id);
      expect([s(trial.get(cash.id)!.debit), s(trial.get(cash.id)!.closing.balance)]).toEqual([s(manual.debit), s(dec(total.toString()))]);
      expect(s(trial.get(revenue.id)!.closing.balance)).toBe(s(dec(total.toString())));

      const seen: string[] = [];
      let cursor: string | null = null;
      let last = dec(0);
      let pages = 0;
      do {
        const page = await ledgerLines(tx, cash.id, MAY, { cursor, limit: 1000 });
        pages += 1;
        expect(s(page.pageOpening)).toBe(s(last));
        seen.push(...page.lines.map((l) => l.id));
        last = page.lines.at(-1)?.balance ?? last;
        expect(s(page.closing)).toBe(s(dec(total.toString())));
        cursor = page.nextCursor;
        expect(page.truncated).toBe(cursor !== null);
      } while (cursor);
      expect(pages).toBe(3);
      expect(new Set(seen).size).toBe(2500);
      const ordered = await tx.accountingLedgerEntry.findMany({
        where: { accountId: cash.id, isCancelled: false },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      expect(seen).toEqual(ordered.map((r) => r.id));
      expect(s(last)).toBe(s(dec(total.toString())));
    });
  }, VOLUME_TIMEOUT);
});
