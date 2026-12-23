/**
 * Integration test: the ledger rows of a journal (PR-11.L0).
 *
 * Fixture year 2523 (unique to this file), everything in rolled-back transactions. The rows expected
 * here were written down against postJournal before the row building moved out of it, so they pin the
 * stored rows: one per journal line, in cents, dated and labelled as below.
 * - A journal with parties over several accounts: party, amounts and description per line, a line
 *   without a description takes the narration, two lines on one account stay two rows.
 * - The fiscal year of the rows is that of the date, at the WIB year boundary too.
 * - ledgerPartyless (payment requests, cash book): the journal lines keep the party, the rows have none.
 * - ledgerRowsForJournal on each of these journals read back from the database gives the stored rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { ledgerRowsForJournal, postJournal, type PostJournalInput } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { postJournalInTx } from '../../services/paymentRequestService';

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

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const Y = 2523;
const DAY = new Date(`${Y}-03-10T00:00:00.000Z`);
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

async function books(tx: Tx) {
  const account = async (rootType: 'ASSET' | 'REVENUE' | 'EXPENSE') =>
    (await tx.account.create({ data: { name: `IT-LRJ ${rootType}`, accountNumber: `IT-LRJ-${tag()}`, accountType: rootType, rootType } })).id;
  const party = async (partyType: 'Customer' | 'Supplier') => (await tx.party.create({ data: { name: `IT-LRJ ${tag()}`, partyType } })).id;
  return {
    fyId: (await createFiscalYear(tx, { year: Y })).id,
    userId: (await createCapUser(tx, [])).userId,
    asset: await account('ASSET'),
    revenue: await account('REVENUE'),
    expense: await account('EXPENSE'),
    customer: await party('Customer'),
    supplier: await party('Supplier'),
  };
}
type Books = Awaited<ReturnType<typeof books>>;

const input = (b: Books, over: Partial<PostJournalInput>): PostJournalInput => ({
  date: DAY, narration: 'IT-LRJ', lines: [], sourceType: 'SYSTEM_DOC', createdBy: b.userId,
  accountRule: DOCUMENT_RULE, partyRule: 'off', ...over,
});

/** Every column of the stored rows that the posting decides, sorted by debit then credit. */
async function storedRows(tx: Tx, journalId: string) {
  const rows = await tx.accountingLedgerEntry.findMany({ where: { referenceId: journalId }, orderBy: [{ debit: 'desc' }, { credit: 'desc' }] });
  return rows.map((r) => ({
    date: r.date.toISOString(), accountId: r.accountId, partyId: r.partyId, debit: r.debit.toFixed(2), credit: r.credit.toFixed(2),
    referenceType: r.referenceType, description: r.description, fiscalYearId: r.fiscalYearId, isCancelled: r.isCancelled,
  }));
}

/** The stored rows are those ledgerRowsForJournal builds from the stored journal. */
async function expectRebuilt(tx: Tx, journalId: string, ledgerPartyless: boolean) {
  const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId }, include: { items: true } });
  const columns = { date: true, accountId: true, partyId: true, debit: true, credit: true, referenceType: true, referenceId: true, description: true, fiscalYearId: true };
  const stored = await tx.accountingLedgerEntry.findMany({ where: { referenceId: journalId }, select: columns });
  const comparable = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r, Object.keys(columns))).sort();
  expect(comparable(ledgerRowsForJournal(journal, { ledgerPartyless }))).toEqual(comparable(stored));
}

d('ledger rows of a posted journal (PR-11.L0)', () => {
  it('writes one row per line with its party, amount and description', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const { journal } = await postJournal(tx, input(b, {
        lines: [
          { accountId: b.asset, debit: '1000000.01', partyId: b.customer, description: 'Piutang uji' },
          { accountId: b.asset, debit: '250000.5', partyId: b.supplier, description: '' },
          { accountId: b.expense, debit: '0.49' },
          { accountId: b.revenue, credit: '1250001', description: 'Pendapatan uji' },
        ],
      }));
      const common = { date: `${Y}-03-10T00:00:00.000Z`, referenceType: 'JournalEntry', fiscalYearId: b.fyId, isCancelled: false };
      expect(await storedRows(tx, journal.id)).toEqual([
        { ...common, accountId: b.asset, partyId: b.customer, debit: '1000000.01', credit: '0.00', description: 'Piutang uji' },
        { ...common, accountId: b.asset, partyId: b.supplier, debit: '250000.50', credit: '0.00', description: 'IT-LRJ' },
        { ...common, accountId: b.expense, partyId: null, debit: '0.49', credit: '0.00', description: 'IT-LRJ' },
        { ...common, accountId: b.revenue, partyId: null, debit: '0.00', credit: '1250001.00', description: 'Pendapatan uji' },
      ]);
      await expectRebuilt(tx, journal.id, false);
    });
  });

  it('takes the fiscal year of the rows from the business day of the date', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      // 1 January 00:00 WIB is still 31 December in UTC.
      const newYear = new Date(`${Y}-01-01T00:00:00+07:00`);
      const { journal } = await postJournal(tx, input(b, {
        date: newYear, lines: [{ accountId: b.expense, debit: 5 }, { accountId: b.asset, credit: 5 }],
      }));
      const rows = await storedRows(tx, journal.id);
      expect(rows.map((r) => [r.date, r.fiscalYearId])).toEqual([[newYear.toISOString(), b.fyId], [newYear.toISOString(), b.fyId]]);
      await expectRebuilt(tx, journal.id, false);
    });
  });

  it('keeps the party off the rows with ledgerPartyless, on the journal lines only', async () => {
    await inRollback(async (tx) => {
      const b = await books(tx);
      const journal = await postJournalInTx(tx, {
        date: DAY, narration: 'Pembayaran uji', fiscalYearId: b.fyId, actorId: b.userId, now: DAY, partyId: b.supplier,
        accountRule: DOCUMENT_RULE,
        lines: [
          { accountId: b.expense, debit: 75000, credit: 0, description: 'Biaya uji' },
          { accountId: b.asset, debit: 0, credit: 75000, description: 'Kas uji' },
        ],
      });
      expect(journal.items.map((i) => i.partyId)).toEqual([b.supplier, b.supplier]);
      const rows = await storedRows(tx, journal.id);
      expect(rows.map((r) => [r.accountId, r.partyId, r.debit, r.credit, r.description, r.fiscalYearId])).toEqual([
        [b.expense, null, '75000.00', '0.00', 'Biaya uji', b.fyId],
        [b.asset, null, '0.00', '75000.00', 'Kas uji', b.fyId],
      ]);
      await expectRebuilt(tx, journal.id, true);
    });
  });
});
