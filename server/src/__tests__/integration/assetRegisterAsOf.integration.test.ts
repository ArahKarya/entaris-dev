/**
 * Integration test: the fixed asset register as of a date (E8-R3, E8-R4, plan step 10 §2.4, PR-10.A0),
 * fixture years 2438-2439.
 *
 * - The register follows journal dates: January's depreciation and February's disposal of 2439 leave
 *   31 December 2438 alone; an entry whose journal was moved to a later day counts from that day; a
 *   voided DEP journal does not count.
 * - legacyDisposed and accumDrift are rows of their own; Cancelled assets count nowhere.
 * - opening_accumulated counts from opening_as_of; a LEGACY asset from the cut-over date, or from the
 *   first fiscal year while none is stored: closing a year moves no figure.
 * - unclaimedBalance: registering a new asset against confirming a LEGACY one.
 * - assetOpeningDay: the cut-over date, the next open year, or no fiscal year.
 * - The migration: old writers give LEGACY; the CHECKs, the unique disposal journal and the foreign
 *   keys refuse.
 *
 * Every test runs in a rollback transaction on its own leaf accounts. Tests that post end with
 * assertReportsAgree on both year ends; registers are compared with the ledger by assertRegistersMatchGl.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type FixedAsset, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { assetOpeningDay, assetRegisterAsOf, unclaimedBalance } from '../../services/assets/assetRegisterAsOf';
import { lockAccounts } from '../../services/coa/accountStructure';
import { systemAccounts } from '../../services/systemAccounts';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { FISCAL_YEAR_MISSING, fiscalYearRange } from '../../utils/periodGuard';
import { createFiscalYear } from '../helpers/periodFixture';
import {
  assertReportsAgree, createReportWorld, leaf, mapCashAccount, postReportJournal, setCutoverDay, type ReportAccount, type ReportWorld,
} from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, buyAsset, createAsset, createAssetAccounts, depreciate, registerDifferences, type AssetAccounts, type RegisterSnapshot,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2438;
const NEXT = 2439;
const JT = 1_000_000;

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

interface AssetWorld extends ReportWorld {
  assets: AssetAccounts;
  gainLoss: ReportAccount;
  nextFyId: string;
}

async function inRollback(fn: (tx: Tx, w: AssetWorld) => Promise<void>, agree = true) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createReportWorld(tx, Y);
        const next = await createFiscalYear(tx, { year: NEXT });
        const w: AssetWorld = {
          ...base,
          assets: await createAssetAccounts(tx),
          gainLoss: await leaf(tx, 'LABA-RUGI-LEPAS', 'EXPENSE', 'OTHER_EXPENSE', 'OPERATING'),
          nextFyId: next.id,
        };
        await mapCashAccount(tx, w.accounts.cash.id);
        await setCutoverDay(tx, `${Y}-01-01`);
        await fn(tx, w);
        if (agree) {
          await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
          await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
        }
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** The register's figures on the fixture's two accounts, in rupiah: [cost, accumulated]. */
async function figures(tx: Tx, w: AssetWorld, day: string): Promise<[number, number]> {
  const { accounts } = await assetRegisterAsOf(tx, day);
  const row = (id: string) => accounts.find((r) => r.accountId === id);
  return [Number(row(w.assets.asset.id)?.cost ?? 0), Number(row(w.assets.accum.id)?.accumulated ?? 0)];
}

/**
 * Takes the differences the database already has on `days`, before the test posts (and after it set the
 * cut-over date); the function returned checks that none of them changed.
 */
async function watchRegister(tx: Tx, days: readonly string[]) {
  const before = new Map<string, RegisterSnapshot>();
  for (const day of days) before.set(day, await registerDifferences(tx, day, ['assets']));
  return async (...only: string[]): Promise<void> => {
    for (const day of only.length > 0 ? only : days) {
      if (!before.has(day)) throw new Error(`watchRegister: ${day} was not watched`);
      await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: before.get(day) });
    }
  };
}

/** Posts the disposal journal (Dr accumulated, Dr cash, Cr asset, loss) and marks the asset Disposed. */
async function disposePosted(tx: Tx, w: AssetWorld, a: FixedAsset, input: { day: string; accumulated: number; proceeds: number }) {
  const cost = Number(a.acquisitionCost);
  const { journal } = await postReportJournal(tx, w, { at: input.day, lines: [
    { accountId: w.assets.accum.id, debit: input.accumulated }, { accountId: w.accounts.cash.id, debit: input.proceeds },
    { accountId: w.gainLoss.id, debit: cost - input.accumulated - input.proceeds }, { accountId: w.assets.asset.id, credit: cost },
  ] });
  await tx.fixedAsset.update({
    where: { id: a.id },
    data: {
      status: 'Disposed', disposalDate: new Date(`${input.day}T00:00:00.000Z`), disposalAmount: input.proceeds,
      disposalKind: 'SALE', disposalJournalEntryId: journal.id, proceedsAccountId: w.accounts.cash.id,
    },
  });
}

/** An old disposal: status and date only, no journal. */
const disposeLegacy = (tx: Tx, a: FixedAsset, day: string) => tx.fixedAsset.update({
  where: { id: a.id }, data: { status: 'Disposed', disposalDate: new Date(`${day}T00:00:00.000Z`), disposalAmount: 0 },
});

/** Opening balance of the asset accounts on the cut-over day: Dr asset, Cr accumulated, Cr capital. */
const openingInGl = (tx: Tx, w: AssetWorld, cost: number, accumulated: number, day = `${Y}-01-01`) => postReportJournal(tx, w, {
  at: day, sourceType: 'OPENING', lines: [
    { accountId: w.assets.asset.id, debit: cost },
    ...(accumulated ? [{ accountId: w.assets.accum.id, credit: accumulated }] : []),
    { accountId: w.accounts.capital.id, credit: cost - accumulated },
  ],
});

d('assetRegisterAsOf', () => {
  it('next year\'s depreciation and disposal leave the figures of 31 December alone', async () => {
    await inRollback(async (tx, w) => {
      const matches = await watchRegister(tx, [`${Y}-06-09`, `${Y}-06-10`, `${Y}-12-31`, `${NEXT}-01-31`, `${NEXT}-02-14`, `${NEXT}-02-15`]);
      const a = await buyAsset(tx, w, w.assets, { acquired: `${Y}-06-01`, journalDay: `${Y}-06-10`, cost: 120 * JT });
      await depreciate(tx, w, a, { period: `${Y}-11`, amount: 2 * JT });
      await depreciate(tx, w, a, { period: `${Y}-12`, amount: 2 * JT });
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([120 * JT, 4 * JT]);

      await depreciate(tx, w, a, { period: `${NEXT}-01`, amount: 2 * JT });
      await disposePosted(tx, w, a, { day: `${NEXT}-02-15`, accumulated: 6 * JT, proceeds: 100 * JT });

      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([120 * JT, 4 * JT]);
      expect(await figures(tx, w, `${NEXT}-02-14`)).toEqual([120 * JT, 6 * JT]);
      expect(await figures(tx, w, `${NEXT}-02-15`)).toEqual([0, 0]);
      // Recognised on the journal's day, not on acquisition_date.
      expect(await figures(tx, w, `${Y}-06-09`)).toEqual([0, 0]);
      expect(await figures(tx, w, `${Y}-06-10`)).toEqual([120 * JT, 0]);

      const after = await assetRegisterAsOf(tx, `${NEXT}-02-15`);
      expect(after.accounts.filter((r) => [w.assets.asset.id, w.assets.accum.id].includes(r.accountId))).toHaveLength(2);
      expect(after.legacyDisposed.filter((r) => r.assetId === a.id)).toEqual([]);
      expect(after.accumDrift.filter((r) => r.assetId === a.id)).toEqual([]);
      await matches();
    });
  }, 60_000);

  it('an entry follows its journal\'s day, not its period', async () => {
    await inRollback(async (tx, w) => {
      const matches = await watchRegister(tx, [`${Y}-12-31`, `${NEXT}-01-01`, `${NEXT}-01-02`]);
      const a = await buyAsset(tx, w, w.assets, { acquired: `${Y}-10-05`, cost: 60 * JT });
      await depreciate(tx, w, a, { period: `${Y}-11`, amount: JT });
      await depreciate(tx, w, a, { period: `${Y}-12`, amount: JT, journalDay: `${NEXT}-01-02` });
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([60 * JT, JT]);
      expect(await figures(tx, w, `${NEXT}-01-01`)).toEqual([60 * JT, JT]);
      expect(await figures(tx, w, `${NEXT}-01-02`)).toEqual([60 * JT, 2 * JT]);
      await matches();
    });
  }, 60_000);

  it('a journal late in the evening (WIB) belongs to that business day', async () => {
    await inRollback(async (tx, w) => {
      const matches = await watchRegister(tx, [`${Y}-12-30`, `${Y}-12-31`]);
      const { journal } = await postReportJournal(tx, w, {
        at: new Date(`${Y}-12-31T23:30:00.000+07:00`),
        lines: [{ accountId: w.assets.asset.id, debit: 10 * JT }, { accountId: w.accounts.capital.id, credit: 10 * JT }],
      });
      await createAsset(tx, w, w.assets, { acquired: `${Y}-12-31`, cost: 10 * JT, source: 'LINK_JOURNAL', journalId: journal.id });
      expect(await figures(tx, w, `${Y}-12-30`)).toEqual([0, 0]);
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([10 * JT, 0]);
      await matches();
    });
  }, 60_000);

  it('a voided DEP journal does not count and shows as drift of the stored figure', async () => {
    await inRollback(async (tx, w) => {
      const matches = await watchRegister(tx, [`${Y}-12-31`]);
      const a = await buyAsset(tx, w, w.assets, { acquired: `${Y}-01-05`, cost: 60 * JT });
      await depreciate(tx, w, a, { period: `${Y}-02`, amount: JT });
      const march = await depreciate(tx, w, a, { period: `${Y}-03`, amount: JT });
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([60 * JT, 2 * JT]);

      // Voided outside the module: the entry is still marked posted and the stored figure still 2 jt.
      await voidJournalByIdInTx(tx, march.journalId, 'penyusutan');
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([60 * JT, JT]);
      await matches();
      const drift = (await assetRegisterAsOf(tx, `${Y}-12-31`)).accumDrift.filter((r) => r.assetId === a.id);
      expect(drift.map((r) => [Number(r.stored), Number(r.expected), Number(r.difference)])).toEqual([[2 * JT, JT, JT]]);
    });
  }, 60_000);

  it('an asset disposed of without a journal is a row of its own, and Cancelled assets count nowhere', async () => {
    await inRollback(async (tx, w) => {
      const matches = await watchRegister(tx, [`${NEXT}-02-09`, `${NEXT}-02-10`]);
      await openingInGl(tx, w, 100 * JT, 0);
      const a = await createAsset(tx, w, w.assets, { acquired: `${Y - 3}-04-01`, cost: 100 * JT });
      expect(a.acquisitionSource).toBe('LEGACY');
      await depreciate(tx, w, a, { period: `${Y}-02`, amount: 5 * JT });
      const cancelled = await createAsset(tx, w, w.assets, { acquired: `${Y}-01-02`, cost: 7 * JT });
      await tx.fixedAsset.update({ where: { id: cancelled.id }, data: { status: 'Cancelled', accumulatedDepreciation: JT } });
      await disposeLegacy(tx, a, `${NEXT}-02-10`);

      const before = await assetRegisterAsOf(tx, `${NEXT}-02-09`);
      expect(before.legacyDisposed.filter((r) => r.assetId === a.id)).toEqual([]);
      expect(await figures(tx, w, `${NEXT}-02-09`)).toEqual([100 * JT, 5 * JT]);
      await matches(`${NEXT}-02-09`);

      const after = await assetRegisterAsOf(tx, `${NEXT}-02-10`);
      expect(await figures(tx, w, `${NEXT}-02-10`)).toEqual([0, 0]);
      const own = after.legacyDisposed.filter((r) => r.assetAccountId === w.assets.asset.id);
      expect(own.map((r) => [r.assetId, r.disposedOn, Number(r.cost), Number(r.accumulated)])).toEqual([[a.id, `${NEXT}-02-10`, 100 * JT, 5 * JT]]);
      expect(after.accumDrift.filter((r) => [a.id, cancelled.id].includes(r.assetId))).toEqual([]);
      // Exactly what that row carries is left in the ledger, signed like each account's balance.
      const left = await registerDifferences(tx, `${NEXT}-02-10`, ['assets']);
      expect([w.assets.asset.id, w.assets.accum.id].map((id) => Number(left.get(`assets:${id}`)))).toEqual([100 * JT, -5 * JT]);
      await expect(matches(`${NEXT}-02-10`)).rejects.toThrow(`assets:${w.assets.asset.id} 0.00 -> 100000000.00`);
    });
  }, 60_000);

  it('opening accumulated depreciation counts from opening_as_of, a LEGACY asset from the cut-over date', async () => {
    await inRollback(async (tx, w) => {
      await setCutoverDay(tx, `${Y}-03-01`);
      const matches = await watchRegister(tx, [`${Y}-02-28`, `${Y}-03-01`, `${Y}-03-31`]);
      await openingInGl(tx, w, 100 * JT + 30 * JT, 40 * JT, `${Y}-03-01`);
      const a = await createAsset(tx, w, w.assets, {
        acquired: `${Y - 2}-05-01`, cost: 100 * JT, source: 'OPENING', opening: { asOf: `${Y}-03-01`, accumulated: 40 * JT },
      });
      await createAsset(tx, w, w.assets, { acquired: `${Y - 1}-05-01`, cost: 30 * JT });
      await depreciate(tx, w, a, { period: `${Y}-03`, amount: JT, journalDay: `${Y}-03-31` });

      expect(await figures(tx, w, `${Y}-02-28`)).toEqual([0, 0]);
      expect(await figures(tx, w, `${Y}-03-01`)).toEqual([130 * JT, 40 * JT]);
      expect(await figures(tx, w, `${Y}-03-31`)).toEqual([130 * JT, 41 * JT]);
      expect((await assetRegisterAsOf(tx, `${Y}-03-31`)).accumDrift.filter((r) => r.assetId === a.id)).toEqual([]);
      await matches();

      // Acquired after the cut-over: from its own acquisition date.
      await createAsset(tx, w, w.assets, { acquired: `${Y}-08-15`, cost: 2 * JT });
      expect((await figures(tx, w, `${Y}-08-14`))[0]).toBe(130 * JT);
      expect((await figures(tx, w, `${Y}-08-15`))[0]).toBe(132 * JT);
    });
  }, 60_000);

  it('without a stored cut-over date, closing the year leaves a LEGACY asset\'s past figures alone', async () => {
    await inRollback(async (tx, w) => {
      await tx.$executeRaw`UPDATE company_settings SET cutover_date = NULL WHERE slug = 'default'`;
      // 2438 becomes the earliest open year, the one a cut-over date would be derived from.
      await tx.fiscalYear.updateMany({ where: { endDate: { lt: startOfBusinessDay(`${Y}-01-01`) } }, data: { isClosed: true } });
      const matches = await watchRegister(tx, [`${Y}-12-31`]);
      const bought = { acquired: `${Y}-03-10`, cost: 120 * JT };
      await postReportJournal(tx, w, { at: bought.acquired, lines: [
        { accountId: w.assets.asset.id, debit: bought.cost }, { accountId: w.accounts.capital.id, credit: bought.cost },
      ] });
      const a = await createAsset(tx, w, w.assets, bought);
      for (const month of ['04', '05', '06']) await depreciate(tx, w, a, { period: `${Y}-${month}`, amount: 2 * JT });
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([120 * JT, 6 * JT]);
      await matches();

      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      expect(await figures(tx, w, `${Y}-12-31`)).toEqual([120 * JT, 6 * JT]);
      await matches();

      // Bought before the first fiscal year: in the register from the start of that year.
      const first = await tx.fiscalYear.findFirstOrThrow({ orderBy: { startDate: 'asc' } });
      const start = fiscalYearRange(first).startDay;
      await createAsset(tx, w, w.assets, { acquired: '1990-05-01', cost: 3 * JT });
      expect((await figures(tx, w, addDays(start, -1)))[0]).toBe(0);
      expect((await figures(tx, w, start))[0]).toBe(3 * JT);
    });
  }, 60_000);
});

d('unclaimedBalance', () => {
  const confirm = (tx: Tx, a: FixedAsset, accumulated: number) => tx.fixedAsset.update({
    where: { id: a.id },
    data: { acquisitionSource: 'OPENING', openingAsOf: new Date(`${Y}-01-01T00:00:00.000Z`), openingAccumulated: accumulated },
  });

  it('LEGACY assets claim against a new registration, not against confirming one of them', async () => {
    await inRollback(async (tx, w) => {
      const { asset, accum } = w.assets;
      await openingInGl(tx, w, 100 * JT, 60 * JT);
      const a = await createAsset(tx, w, w.assets, { acquired: `${Y - 2}-01-10`, cost: 100 * JT });
      const b = await createAsset(tx, w, w.assets, { acquired: `${Y - 2}-01-10`, cost: 100 * JT });
      await depreciate(tx, w, b, { period: `${Y}-02`, amount: 3 * JT });
      await lockAccounts(tx, [asset.id, accum.id]);
      const left = async (kind: 'COST' | 'ACCUM', ignoreUnconfirmedLegacy?: boolean) =>
        Number(await unclaimedBalance(tx, kind === 'COST' ? asset.id : accum.id, { kind, ignoreUnconfirmedLegacy }));

      expect(await left('COST')).toBe(-100 * JT);
      expect(await left('COST', true)).toBe(100 * JT);
      // The posted entry is on the contra account in both modes: 63 jt there, 3 jt of it explained.
      expect(await left('ACCUM')).toBe(60 * JT);
      expect(await left('ACCUM', true)).toBe(60 * JT);

      // A confirmed: its cost and opening accumulated are taken, nothing is left for B.
      await confirm(tx, a, 60 * JT);
      expect(await left('COST', true)).toBe(0);
      expect(await left('ACCUM', true)).toBe(0);
    });
  }, 60_000);

  it('disposed without a journal still claims, disposed with a journal does not', async () => {
    await inRollback(async (tx, w) => {
      const { asset, accum } = w.assets;
      await openingInGl(tx, w, 80 * JT, 20 * JT);
      const old = await createAsset(tx, w, w.assets, { acquired: `${Y - 2}-01-10`, cost: 50 * JT });
      await confirm(tx, old, 20 * JT);
      await disposeLegacy(tx, old, `${Y}-04-01`);
      const sold = await buyAsset(tx, w, w.assets, { acquired: `${Y}-05-02`, cost: 24 * JT });
      await depreciate(tx, w, sold, { period: `${Y}-06`, amount: 2 * JT });
      const cancelled = await createAsset(tx, w, w.assets, { acquired: `${Y}-05-02`, cost: 9 * JT, source: 'NEW_JOURNAL' });
      await tx.fixedAsset.update({ where: { id: cancelled.id }, data: { status: 'Cancelled' } });
      await lockAccounts(tx, [asset.id, accum.id]);

      const both = async () => [
        Number(await unclaimedBalance(tx, asset.id, { kind: 'COST' })), Number(await unclaimedBalance(tx, accum.id, { kind: 'ACCUM' })),
      ];
      expect(await both()).toEqual([30 * JT, 0]);
      await disposePosted(tx, w, sold, { day: `${Y}-06-20`, accumulated: 2 * JT, proceeds: 10 * JT });
      expect(await both()).toEqual([30 * JT, 0]);
    });
  }, 60_000);
});

d('assetOpeningDay', () => {
  it('is the cut-over date while its year is open, else the start of the next open year', async () => {
    await inRollback(async (tx, w) => {
      await setCutoverDay(tx, `${Y}-03-01`);
      expect(await assetOpeningDay(tx, w.userId)).toEqual({ day: `${Y}-03-01`, cutoverYearClosed: false });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      expect(await assetOpeningDay(tx, w.userId)).toEqual({ day: `${NEXT}-01-01`, cutoverYearClosed: true });
      await tx.fiscalYear.update({ where: { id: w.nextFyId }, data: { isClosed: true } });
      await expect(assetOpeningDay(tx, w.userId)).rejects.toMatchObject({ code: FISCAL_YEAR_MISSING });
    }, false);
  }, 60_000);

  it('refuses a cut-over date without a fiscal year', async () => {
    await inRollback(async (tx, w) => {
      await setCutoverDay(tx, `${Y - 1}-06-01`);
      await expect(assetOpeningDay(tx, w.userId)).rejects.toMatchObject({ code: FISCAL_YEAR_MISSING });
    }, false);
  }, 60_000);
});

d('migration fixed_asset_register_columns', () => {
  it('defaults to LEGACY and refuses unknown values, a residual above cost, a shared disposal journal and deleting a linked journal', async () => {
    await inRollback(async (tx, w) => {
      const a = await createAsset(tx, w, w.assets, { acquired: `${Y}-01-05`, cost: 10 * JT });
      const b = await createAsset(tx, w, w.assets, { acquired: `${Y}-01-05`, cost: 10 * JT });
      expect(a).toMatchObject({ acquisitionSource: 'LEGACY', openingAsOf: null, disposalJournalEntryId: null, disposalKind: null });
      expect(Number(a.openingAccumulated)).toBe(0);

      const refused = async (name: string, run: () => Promise<unknown>) => {
        await tx.$executeRawUnsafe('SAVEPOINT refused');
        await expect(run(), name).rejects.toThrow(name);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT refused');
      };
      const set = (id: string, data: Prisma.FixedAssetUncheckedUpdateInput) => tx.fixedAsset.update({ where: { id }, data });
      await refused('fixed_assets_acquisition_source_check', () => set(a.id, { acquisitionSource: 'GIFT' }));
      await refused('fixed_assets_disposal_kind_check', () => set(a.id, { disposalKind: 'GIFT' }));
      await refused('fixed_assets_salvage_within_cost_check', () => set(a.id, { salvageValue: 10 * JT + 1 }));
      await set(a.id, { salvageValue: 10 * JT });

      const { journal } = await openingInGl(tx, w, 10 * JT, 0);
      await set(a.id, { disposalJournalEntryId: journal.id, acquisitionJournalEntryId: journal.id });
      await set(b.id, { acquisitionJournalEntryId: journal.id });
      await refused('disposal_journal_entry_id', () => set(b.id, { disposalJournalEntryId: journal.id }));
      await refused('journal_entry_id_fkey', () => tx.journalEntry.delete({ where: { id: journal.id } }));
    }, false);
  }, 60_000);
});
