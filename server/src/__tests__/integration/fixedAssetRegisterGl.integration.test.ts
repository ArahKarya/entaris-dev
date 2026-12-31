/**
 * Integration test: the fixed asset register against the ledger (E8-R1, E8-R4, plan step 10 PR-10.A9;
 * services/assets/fixedAssetRegisterCheck.ts, routes/health/assetChecks.ts), fixture years 2453-2454.
 *
 * - No difference at either year end while the next year has already depreciated and sold an asset.
 * - A 5 jt journal to a fixed asset account by a journal.control holder is a 5 jt difference.
 * - An old asset of 100 / 60 jt disposed of without a journal gives two legacyDisposed rows; what they do
 *   not explain is a row of its own, and a disposal corrected by hand gives none and takes no other
 *   difference on the account.
 * - An opposite difference on the same account hides the old disposal from the rows, not from the message.
 * - Land without an accumulated account gives no difference, bought or sold.
 * - A depreciation journal no posted schedule row points at is found, until it is voided.
 * - GET /health-check: the three checks, with the number of unconfirmed old assets.
 *
 * Rollback transactions on accounts of their own, with "today" pinned; the database's other rows are
 * left out by account, or compared before and after.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient, type FixedAsset } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import healthCheckRouter from '../../routes/healthCheck';
import journalsRouter from '../../routes/journals';
import { checkFixedAssetsVsGl, DEPRECIATION_JOURNALS_CHECK, FIXED_ASSET_DRIFT_CHECK, FIXED_ASSETS_VS_GL_CHECK } from '../../routes/health/assetChecks';
import { assetRegisterAsOf } from '../../services/assets/assetRegisterAsOf';
import { countUnconfirmedLegacyAssets, findFixedAssetRegisterDiffs, findOrphanDepreciationJournals } from '../../services/assets/fixedAssetRegisterCheck';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { translateMessage } from '../../i18n/translateMessage';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertRegistersMatchGl, createAsset, createRegisterWorld, depreciate, registerAsset, registerDifferences, type AssetAccounts, type RegisterSnapshot,
  type RegisterWorld, depreciateFromNextMonth,
} from '../helpers/registerFixture';
import { assertReportsAgree, postReportJournal, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2453;
const NEXT = Y + 1;
const JT = 1_000_000;
const YEAR_ENDS = [`${Y}-12-31`, `${NEXT}-12-31`] as const;
const TODAY = `${NEXT}-03-15`;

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
});
afterEach(() => { vi.useRealTimers(); });

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends RegisterWorld {
  assets: AssetAccounts;
  actor: { userId: string; role: string };
  /** Register differences of the whole database before the test posted, per year end. */
  before: ReadonlyMap<string, RegisterSnapshot>;
}

/** Runs `fn` in a rolled-back world on TODAY, cut-over 1 January of the first year; the reports agree afterwards. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  const reset = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T03:00:00Z`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      reset();
      const base = await createRegisterWorld(tx, Y);
      await createFiscalYear(tx, { year: NEXT });
      await setCutoverDay(tx, `${Y}-01-01`);
      const before = new Map<string, RegisterSnapshot>();
      for (const day of YEAR_ENDS) before.set(day, await registerDifferences(tx, day, ['assets']));
      await fn(tx, {
        ...base, before,
        assets: { asset: base.registers.fixedAsset, accum: base.registers.accumulated, expense: base.registers.depreciationExpense },
        actor: await createCapUser(tx, ['doc.cancel', 'journal.control'], { perms: { fixed_assets: 'edit', journal: 'edit' } }),
      });
      for (const day of YEAR_ENDS) await assertReportsAgree(tx, { day, fyStart: `${day.slice(0, 4)}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    reset();
  }
}

/** No account of the database changed its difference since the world was built. */
async function assertMatches(tx: Tx, w: World, days: readonly string[] = YEAR_ENDS) {
  for (const day of days) await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: w.before.get(day) });
}

/** The differences on the world's two accounts in jt: [account, gl, register, difference, note]. */
async function diffs(tx: Tx, w: World, asOf: string = YEAR_ENDS[1]) {
  const names = new Map([[w.assets.asset.id, 'asset'], [w.assets.accum.id, 'accum']]);
  return (await findFixedAssetRegisterDiffs(tx, { asOf }))
    .filter((r) => names.has(r.accountId))
    .map((r) => [names.get(r.accountId), Number(r.gl) / JT, Number(r.register) / JT, Number(r.difference) / JT, r.note ?? null])
    .sort((a, b) => String(b[0]).localeCompare(String(a[0])));
}

const ok = (r: RouteResult): RouteResult => {
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r;
};
const post = (w: World, path: string, id: string, body: Record<string, unknown>) =>
  callRoute(fixedAssetsRouter, 'post', path, { ...w.actor, params: { id }, body });

/** Posts the schedule rows of the months given ('2453-02') through the route. */
async function postMonths(tx: Tx, w: World, id: string, months: readonly string[]) {
  for (const month of months) {
    const entry = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: id, periodDate: new Date(`${month}-01`) } });
    ok(await post(w, '/:id/depreciate', id, { entryId: entry.id }));
  }
}
const sell = async (w: World, id: string, disposalDate: string, disposalAmount: number) =>
  ok(await post(w, '/:id/dispose', id, { disposalDate, kind: 'SALE', disposalAmount, proceedsAccountId: w.accounts.cash.id }));

/** An imported machine (100 jt unless given) whose cost and 60 jt depreciation are in the opening balance, disposed of without a journal. */
async function oldDisposedMachine(tx: Tx, w: World, disposed: string, costJt = 100): Promise<FixedAsset> {
  await postReportJournal(tx, w, { at: `${Y}-01-01`, lines: [
    { accountId: w.assets.asset.id, debit: costJt * JT }, { accountId: w.accounts.capital.id, credit: costJt * JT },
  ] });
  const asset = await createAsset(tx, w, w.assets, { acquired: `${Y - 3}-05-10`, cost: costJt * JT });
  for (const month of ['01', '02', '03']) await depreciate(tx, w, asset, { period: `${Y}-${month}`, amount: 20 * JT });
  return tx.fixedAsset.update({ where: { id: asset.id }, data: { status: 'Disposed', disposalDate: new Date(`${disposed}T00:00:00.000Z`) } });
}

d('fixed asset register against the ledger', () => {
  it('has no difference at a year end while the next year is already running', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await registerAsset(w, { day: `${Y}-09-10`, cost: 24 * JT, months: 24 });
      await postMonths(tx, w, id, [`${Y}-10`, `${Y}-11`, `${Y}-12`]);
      // An asset confirmed with its opening balance, already in the ledger.
      await postReportJournal(tx, w, { at: `${Y}-01-01`, lines: [
        { accountId: w.assets.asset.id, debit: 50 * JT }, { accountId: w.assets.accum.id, credit: 20 * JT }, { accountId: w.accounts.capital.id, credit: 30 * JT },
      ] });
      await createAsset(tx, w, w.assets, { acquired: `${Y - 2}-04-01`, cost: 50 * JT, source: 'OPENING', opening: { asOf: `${Y}-01-01`, accumulated: 20 * JT } });
      await assertMatches(tx, w);

      await postMonths(tx, w, id, [`${NEXT}-01`]);
      await sell(w, id, `${NEXT}-02-10`, 15 * JT);
      expect(await diffs(tx, w, YEAR_ENDS[0])).toEqual([]);
      expect(await diffs(tx, w)).toEqual([]);
      await assertMatches(tx, w, [...YEAR_ENDS]);
    });
  });

  it('shows a journal.control journal of 5 jt to a fixed asset account as a difference of 5 jt', async () => {
    await inWorld(async (tx, w) => {
      ok(await callRoute(journalsRouter, 'post', '/', { ...w.actor, body: {
        date: `${Y}-06-10`, narration: 'IT-A9 aset tanpa register', controlReason: 'Alasan uji akun kontrol',
        items: [{ accountId: w.assets.asset.id, debit: 5 * JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: 5 * JT }],
      } }));
      expect(await diffs(tx, w, `${Y}-06-09`)).toEqual([]);
      expect(await diffs(tx, w, `${Y}-06-10`)).toEqual([['asset', 5, 0, 5, null]]);
      expect(await diffs(tx, w)).toEqual([['asset', 5, 0, 5, null]]);
    });
  });

  it('labels what an old disposal without a journal left behind, apart from any other difference', async () => {
    await inWorld(async (tx, w) => {
      await oldDisposedMachine(tx, w, `${Y}-06-15`);
      const left = [['asset', 100, 0, 100, 'legacyDisposed'], ['accum', -60, 0, -60, 'legacyDisposed']];
      expect(await diffs(tx, w, `${Y}-06-14`)).toEqual([]);
      expect(await diffs(tx, w, `${Y}-06-15`)).toEqual(left);

      // An asset still in use on the same account, and 5 jt nobody registered.
      await registerAsset(w, { day: `${Y}-08-01`, cost: 12 * JT, months: 12 });
      await postReportJournal(tx, w, { at: `${Y}-09-01`, lines: [{ accountId: w.assets.asset.id, debit: 5 * JT }, { accountId: w.accounts.cash.id, credit: 5 * JT }] });
      expect(await diffs(tx, w)).toEqual([left[0], ['asset', 17, 12, 5, null], left[1]]);
    });
  });

  it('leaves out an old disposal the accountant journalled by hand', async () => {
    await inWorld(async (tx, w) => {
      await oldDisposedMachine(tx, w, `${Y}-06-15`);
      await postReportJournal(tx, w, { at: `${Y}-07-01`, lines: [
        { accountId: w.assets.accum.id, debit: 60 * JT }, { accountId: w.registers.disposal.id, debit: 40 * JT }, { accountId: w.assets.asset.id, credit: 100 * JT },
      ] });
      expect(await diffs(tx, w)).toEqual([]);
      await assertMatches(tx, w);
      // Corrected for more than the asset was worth: the excess is not the old disposal's.
      await postReportJournal(tx, w, { at: `${Y}-07-02`, lines: [{ accountId: w.registers.disposal.id, debit: 3 * JT }, { accountId: w.assets.asset.id, credit: 3 * JT }] });
      expect(await diffs(tx, w)).toEqual([['asset', -3, 0, -3, null]]);
      // 5 jt nobody registered is not the old disposal's either, though the asset cost more than that.
      await postReportJournal(tx, w, { at: `${Y}-07-03`, lines: [{ accountId: w.assets.asset.id, debit: 8 * JT }, { accountId: w.accounts.cash.id, credit: 8 * JT }] });
      expect(await diffs(tx, w)).toEqual([['asset', 5, 0, 5, null]]);
    });
  });

  it('labels the old disposals that are left when the accountant journalled another one by hand', async () => {
    await inWorld(async (tx, w) => {
      for (const costJt of [100, 80, 70]) await oldDisposedMachine(tx, w, `${Y}-06-15`, costJt);
      await postReportJournal(tx, w, { at: `${Y}-07-01`, lines: [
        { accountId: w.assets.accum.id, debit: 60 * JT }, { accountId: w.registers.disposal.id, debit: 40 * JT }, { accountId: w.assets.asset.id, credit: 100 * JT },
      ] });
      // 80 + 70, not the 100 that is corrected and 50 of nobody.
      const accum = ['accum', -120, 0, -120, 'legacyDisposed'];
      expect(await diffs(tx, w)).toEqual([['asset', 150, 0, 150, 'legacyDisposed'], accum]);
      // 155 jt fits no whole number of them.
      await postReportJournal(tx, w, { at: `${Y}-09-01`, lines: [{ accountId: w.assets.asset.id, debit: 5 * JT }, { accountId: w.accounts.cash.id, credit: 5 * JT }] });
      expect(await diffs(tx, w)).toEqual([['asset', 155, 0, 155, null], accum]);
    });
  });

  it('names an old disposal that an asset missing from the ledger hides on the same account', async () => {
    await inWorld(async (tx, w) => {
      const old = await oldDisposedMachine(tx, w, `${Y}-06-15`);
      const { cost, accumulated } = (await assetRegisterAsOf(tx, TODAY)).legacyDisposed
        .reduce((sum, r) => ({ cost: sum.cost + Number(r.cost), accumulated: sum.accumulated + Number(r.accumulated) }), { cost: 0, accumulated: 0 });
      const others = (await assetRegisterAsOf(tx, TODAY)).legacyDisposed.filter((r) => r.assetId !== old.id).length;
      const named = async () => {
        const { message } = await checkFixedAssetsVsGl();
        expect(message).toContain(
          `${others + 1} aset lama dilepas tanpa jurnal (harga perolehan Rp ${cost.toLocaleString('id-ID')}, akumulasi Rp ${accumulated.toLocaleString('id-ID')})`,
        );
        if (others === 0) expect(message).toContain(old.assetNumber);
      };
      const accum = ['accum', -60, 0, -60, 'legacyDisposed'];

      // Registered without a journal, its purchase was expensed: 30 jt, then 100 jt in all.
      await createAsset(tx, w, w.assets, { acquired: `${Y}-02-01`, cost: 30 * JT });
      expect(await diffs(tx, w)).toEqual([['asset', 100, 30, 70, null], accum]);
      await named();
      await createAsset(tx, w, w.assets, { acquired: `${Y}-02-01`, cost: 70 * JT });
      expect(await diffs(tx, w)).toEqual([accum]);
      await named();
    });
  });

  it('has no difference for land, which has no accumulated account, bought or sold', async () => {
    await inWorld(async (tx, w) => {
      const land = ok(await callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: {
        name: 'IT-A9 Tanah', category: 'Tanah', acquisitionDate: `${Y}-04-05`, acquisitionCost: 200 * JT, depreciationMethod: 'none',
        assetAccountId: w.assets.asset.id, acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id,
      } }));
      expect(land.body.accumulatedDepAccount).toBeNull();
      expect(await diffs(tx, w, YEAR_ENDS[0])).toEqual([]);

      const sold = await sell(w, land.body.id, `${NEXT}-03-01`, 250 * JT);
      expect(sold.body).toMatchObject({ gainLoss: 50 * JT, accumulatedDepreciation: 0 });
      expect(await tx.journalItem.count({ where: { journalEntryId: sold.body.journalEntryId } })).toBe(3);
      expect(await diffs(tx, w)).toEqual([]);
      await assertMatches(tx, w);
    });
  });

  it('finds a depreciation journal no posted schedule row points at, until it is voided', async () => {
    await inWorld(async (tx, w) => {
      const known = new Set((await findOrphanDepreciationJournals(tx)).map((j) => j.journalId));
      const orphans = async () => (await findOrphanDepreciationJournals(tx)).filter((j) => !known.has(j.journalId));
      const { id } = await registerAsset(w, { day: `${Y}-01-10`, cost: 12 * JT, months: 12 });
      await postMonths(tx, w, id, [`${Y}-02`, `${Y}-03`]);
      expect(await orphans()).toEqual([]);

      const doubled = (await postReportJournal(tx, w, {
        at: `${Y}-03-01`, sourceType: 'DEPRECIATION', narration: 'IT-A9 susut dobel',
        lines: [{ accountId: w.assets.expense.id, debit: JT }, { accountId: w.assets.accum.id, credit: JT }],
      })).journal;
      const found = await orphans();
      expect(found).toMatchObject([{ journalId: doubled.id, entryNumber: doubled.entryNumber, day: `${Y}-03-01`, narration: 'IT-A9 susut dobel' }]);
      expect(found[0].amount.toNumber()).toBe(JT);
      expect(await diffs(tx, w)).toEqual([['accum', -3, -2, -1, null]]);

      // From before journals had a source, only the number tells; any other number without a source does not.
      await tx.journalEntry.update({ where: { id: doubled.id }, data: { sourceType: null } });
      expect(await orphans()).toEqual([]);
      await tx.journalEntry.update({ where: { id: doubled.id }, data: { entryNumber: `DEP-ITA9-${Date.now()}` } });
      expect(await orphans()).toHaveLength(1);

      await voidJournalByIdInTx(tx, doubled.id, 'penyusutan', { cancelledById: w.userId, cancelReason: 'IT-A9 dobel' });
      expect(await orphans()).toEqual([]);
      await assertMatches(tx, w);
    });
  });

  it('GET /health-check lists the three checks and counts the old assets nobody confirmed', async () => {
    await inWorld(async (tx, w) => {
      const health = async () => {
        const res = ok(await callRoute(healthCheckRouter, 'get', '/', w.actor));
        const of = (name: string) => res.body.data.checks.find((c: { name: string }) => c.name === name);
        return { gl: of(FIXED_ASSETS_VS_GL_CHECK), journals: of(DEPRECIATION_JOURNALS_CHECK), drift: of(FIXED_ASSET_DRIFT_CHECK) };
      };
      const start = await health();
      const unconfirmed = await countUnconfirmedLegacyAssets(tx);

      await oldDisposedMachine(tx, w, `${Y}-06-15`);
      await postReportJournal(tx, w, { at: `${NEXT}-01-05`, lines: [{ accountId: w.assets.asset.id, debit: 7 * JT }, { accountId: w.accounts.capital.id, credit: 7 * JT }] });
      const inUse = await createAsset(tx, w, w.assets, { acquired: `${NEXT}-01-05`, cost: 7 * JT });
      await tx.fixedAsset.update({ where: { id: inUse.id }, data: { accumulatedDepreciation: 2 * JT } });
      await postReportJournal(tx, w, {
        at: `${NEXT}-02-01`, sourceType: 'DEPRECIATION', lines: [{ accountId: w.assets.expense.id, debit: JT }, { accountId: w.assets.accum.id, credit: JT }],
      });
      // After today: not in today's comparison.
      await postReportJournal(tx, w, { at: `${NEXT}-04-01`, lines: [{ accountId: w.assets.asset.id, debit: JT }, { accountId: w.accounts.cash.id, credit: JT }] });

      const now = await health();
      // Two legacyDisposed rows and the doubled depreciation (-1 jt).
      expect(now.gl).toMatchObject({ status: 'warning', count: start.gl.count + 3, fixable: false });
      // The disposed one is not waiting for a confirmation.
      expect(await countUnconfirmedLegacyAssets(tx)).toBe(unconfirmed + 1);
      expect(now.gl.message).toContain(`${unconfirmed + 1} aset lama belum dipastikan`);
      expect(translateMessage(now.gl.message, 'en')).toContain(`${unconfirmed + 1} old assets not confirmed yet`);
      expect(now.journals).toMatchObject({ status: 'warning', count: start.journals.count + 1 });
      expect(now.drift).toMatchObject({ status: 'warning', count: start.drift.count + 1 });
      if (start.drift.count === 0) {
        expect(now.drift.details).toEqual([{ asset_number: inUse.assetNumber, asset_name: inUse.name, stored: 2 * JT, expected: 0, difference: 2 * JT }]);
      }
    });
  });
});
