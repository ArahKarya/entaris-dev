/**
 * E8-R3 (PR-10.A3b): the disposal journal of an asset disposed of before disposals were posted, its undo,
 * and the EAM asset of an Active fixed asset. Fixture years 2442-2443; the clock is set per test.
 *
 * - catchUp: machine of 100 jt with 60 jt accumulated, sold for 50 jt: gain 10 jt; the month it still owed is
 *   posted with it, the journal is dated later than the disposal and the register follows the journal.
 * - Months the old code posted after the disposal are cleared with it; only a journal after journalDate refuses.
 * - A closed disposal year: the journal of today against retained earnings; arrears first, or acknowledged.
 * - restoreTo: Disposed again with the old date and amount, left out of the bulk depreciation.
 * - No API route opens catchUp or restoreTo, and the ordinary cancel refuses a caught-up disposal.
 * - EAM: RETIRED / LOST refused, single and bulk, until the linked fixed asset is disposed of.
 *
 * Rollback transactions only.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient, type FixedAsset } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import Decimal from 'decimal.js';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import gaAssetsRouter from '../../routes/ga/assets';
import { assetRegisterAsOf } from '../../services/assets/assetRegisterAsOf';
import {
  ASSET_LEGACY_UNCONFIRMED, DISPOSAL_BEFORE_POSTED_DEPRECIATION, DISPOSAL_DATE_INVALID, DISPOSAL_HAS_ARREARS, DISPOSAL_IS_CATCH_UP, DISPOSAL_NOT_CATCH_UP,
  cancelDisposalInTx, disposeFixedAssetInTx, planDisposal, type DisposeFixedAssetInput,
} from '../../services/assets/fixedAssetDisposal';
import { postDepreciationArrearsInTx } from '../../services/assets/fixedAssetPosting';
import { buildMonthlySchedule, firstDepreciationPeriod } from '../../services/assets/monthlySchedule';
import { FIXED_ASSET_NOT_ACTIVE } from '../../services/fixedAssetDepreciationCancel';
import { GA_ASSET_HAS_ACTIVE_FIXED_ASSET } from '../../services/fixedAssetGaLink';
import { ACCOUNT_CONTROL, ACCOUNT_ROOT_TYPE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { translateMessage } from '../../i18n/translateMessage';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { cancelTrail } from '../../utils/cancelClaim';
import { PERIOD_CLOSED } from '../../utils/periodGuard';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertRegistersMatchGl, buyAsset, createAsset, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterSnapshot, type RegisterWorld,
} from '../helpers/registerFixture';
import { assertReportsAgree, leaf, postReportJournal, type ReportAccount } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2442;
const NEXT = Y + 1;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});
afterEach(() => { vi.useRealTimers(); });

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends RegisterWorld { retained: ReportAccount; actor: { userId: string; role: string }; now: Date }

/** Runs `fn` in a rolled-back world at 10:00 WIB of `today`, then checks reports and asset register at the end of both years. */
async function inWorld(today: string, fn: (tx: Tx, w: World) => Promise<void>) {
  const now = new Date(`${today}T03:00:00Z`);
  // Only the Date clock moves, so transaction timeouts keep working.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      const retained = await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING');
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', retained.id);
      await createFiscalYear(tx, { year: NEXT });
      const w: World = { ...base, retained, now, actor: await createCapUser(tx, ['doc.cancel']) };
      const ends = [`${Y}-12-31`, `${NEXT}-12-31`];
      const before: RegisterSnapshot[] = [];
      for (const day of ends) before.push(await registerDifferences(tx, day, ['assets']));
      await fn(tx, w);
      for (const [i, day] of ends.entries()) {
        await assertReportsAgree(tx, { day, fyStart: `${day.slice(0, 4)}-01-01` });
        await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: before[i] });
      }
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  }
}

const assetAccounts = (w: World) => ({ asset: w.registers.fixedAsset, accum: w.registers.accumulated, expense: w.registers.depreciationExpense });

/** A machine of 100 jt bought with its own journal on 15 January, depreciated by 10 jt a month from February. */
async function machine(tx: Tx, w: World, postedMonths: number): Promise<FixedAsset> {
  const asset = await buyAsset(tx, w, assetAccounts(w), { acquired: `${Y}-01-15`, cost: 100 * JT });
  const rows = buildMonthlySchedule({ total: new Decimal(100 * JT), months: 10, firstPeriod: firstDepreciationPeriod(`${Y}-01-15`, 'NEXT_MONTH') });
  await tx.depreciationEntry.createMany({ data: rows.map((r) => ({ fixedAssetId: asset.id, ...r })) });
  for (const { id: entryId } of await tx.depreciationEntry.findMany({ where: { fixedAssetId: asset.id }, orderBy: { seq: 'asc' }, take: postedMonths })) {
    const r = await callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', { params: { id: asset.id }, body: { entryId }, ...w.actor });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  return asset;
}
/** What the old disposal wrote: the status, the date and the amount, no journal. */
const disposeOldWay = (tx: Tx, id: string, day: string, amount: number) =>
  tx.fixedAsset.update({ where: { id }, data: { status: 'Disposed', disposalDate: new Date(day), disposalAmount: amount } });

const catchUpInput = (w: World, assetId: string, over: Partial<DisposeFixedAssetInput> & Pick<DisposeFixedAssetInput, 'disposalDate' | 'catchUp'>): DisposeFixedAssetInput =>
  ({ assetId, kind: 'SALE', proceeds: 50 * JT, proceedsAccountId: w.accounts.cash.id, actorId: w.userId, now: w.now, ...over });

/** Rejects with `code`, writes nothing (savepoint) and has an English message. */
async function refused(tx: Tx, run: () => Promise<unknown>, code: string): Promise<string> {
  await tx.$executeRawUnsafe('SAVEPOINT refused');
  const error = await run().then(() => null, (e: { code?: string; message: string }) => e);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT refused');
  expect(error?.code, error?.message ?? 'not refused').toBe(code);
  expect(translateMessage(error!.message, 'en')).not.toBe(error!.message);
  return error!.message;
}

/** The ordinary cancel of the API leaves a caught-up disposal as it is. */
async function cancelRefused(tx: Tx, w: World, id: string): Promise<void> {
  const before = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
  const r = await callRoute(fixedAssetsRouter, 'post', '/:id/dispose/cancel', { params: { id }, body: { reason: 'Nilai jual salah' }, ...w.actor });
  expect(r).toMatchObject({ status: 400, body: { code: DISPOSAL_IS_CATCH_UP } });
  expect(translateMessage(r.body.error, 'en')).not.toBe(r.body.error);
  expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).toEqual(before);
  expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: before.disposalJournalEntryId! } })).status).toBe('Submitted');
}

/** Ledger balances in jt at the end of a day: asset, accumulated, gain/loss (loss positive), cash, retained earnings. */
async function gl(tx: Tx, w: World, asOf = `${NEXT}-12-31`): Promise<number[]> {
  const ids = [w.registers.fixedAsset, w.registers.accumulated, w.registers.disposal, w.accounts.cash, w.retained].map((a) => a.id);
  const balances = await accountBalancesAsOf(tx, asOf, { accountIds: ids });
  return ids.map((id) => Number(balances.get(id)?.balance ?? 0) / JT);
}
const linesOf = async (tx: Tx, journalId: string) =>
  (await tx.journalItem.findMany({ where: { journalEntryId: journalId } })).map((i) => [i.accountId, Number(i.debit), Number(i.credit)]);

d('disposal caught up after the fact', () => {
  it('disposed of without a journal, 100 less 60, sold for 50: gain 10; undone to Disposed and caught up again', async () => {
    await inWorld(`${Y}-10-05`, async (tx, w) => {
      const { id, assetNumber } = await machine(tx, w, 5); // February to June; July is still owed
      const D = `${Y}-07-20`;
      await disposeOldWay(tx, id, D, 50 * JT);
      const input = catchUpInput(w, id, { disposalDate: D, catchUp: { journalDate: `${Y}-09-30` } });

      // Not through the API: the ordinary disposal and its preview refuse it, whatever the body holds.
      const body = { disposalDate: D, kind: 'SALE', disposalAmount: 50 * JT, proceedsAccountId: w.accounts.cash.id, catchUp: input.catchUp };
      expect((await callRoute(fixedAssetsRouter, 'post', '/:id/dispose', { params: { id }, body, ...w.actor })).body.code).toBe(FIXED_ASSET_NOT_ACTIVE);
      const query = { disposalDate: D, catchUp: JSON.stringify(input.catchUp) };
      expect((await callRoute(fixedAssetsRouter, 'get', '/:id/dispose/preview', { params: { id }, query, ...w.actor })).body.code).toBe(FIXED_ASSET_NOT_ACTIVE);

      const dryRun = await planDisposal(tx, input, { lock: false });
      expect([dryRun.accumulated, dryRun.gainLoss].map(Number)).toEqual([60 * JT, 10 * JT]);
      expect(dryRun.planned.map((p) => p.posting.day)).toEqual([`${Y}-07-01`]);

      const done = await disposeFixedAssetInTx(tx, input);
      expect(done).toMatchObject({ entryNumber: `JV-${Y}09-0001`, posted: [{ entryNumber: `DEP-${Y}07-0001` }] });
      const expected = [
        [w.accounts.cash.id, 50 * JT, 0], [w.registers.accumulated.id, 60 * JT, 0], [w.registers.fixedAsset.id, 0, 100 * JT], [w.registers.disposal.id, 0, 10 * JT],
      ];
      const lines = await linesOf(tx, done.journalEntryId);
      expect(lines).toHaveLength(4);
      expect(lines).toEqual(expect.arrayContaining(expected));
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: done.journalEntryId } })).toMatchObject({
        date: new Date(`${Y}-09-30`), sourceType: 'SYSTEM_DOC', sourceKey: `ASSET_DISPOSAL_CATCHUP:${id}`,
        narration: expect.stringContaining(`Pelepasan susulan aset ${assetNumber} (dijual ${D})`),
      });
      expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id } }))
        .toMatchObject({ status: 'Disposed', disposalDate: new Date(D), disposalKind: 'SALE', disposalJournalEntryId: done.journalEntryId });
      expect(await gl(tx, w)).toEqual([0, 0, -10, 50, 0]);
      // Between the disposal and its journal the ledger still holds the machine, and so does the register.
      expect(await gl(tx, w, `${Y}-08-31`)).toEqual([100, -60, 0, 0, 0]);
      expect((await assetRegisterAsOf(tx, `${Y}-08-31`)).accounts.find((a) => a.accountId === w.registers.fixedAsset.id)?.register.toNumber()).toBe(100 * JT);
      await refused(tx, () => disposeFixedAssetInTx(tx, input), DISPOSAL_NOT_CATCH_UP);
      await cancelRefused(tx, w, id);

      const trail = cancelTrail(w.userId, 'Undo perbaikan');
      await cancelDisposalInTx(tx, id, trail, { restoreTo: { disposalDate: D, disposalAmount: 50 * JT } });
      const undone = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
      expect(undone).toMatchObject({
        status: 'Disposed', disposalDate: new Date(D), disposalJournalEntryId: null, disposalKind: null, proceedsAccountId: null, disposalNotes: null,
      });
      expect(Number(undone.disposalAmount)).toBe(50 * JT);
      expect(await gl(tx, w)).toEqual([100, -60, 0, 0, 0]);
      expect((await assetRegisterAsOf(tx, `${Y}-12-31`)).legacyDisposed.find((r) => r.assetId === id)).toMatchObject({ disposedOn: D });
      const bulk = await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { body: { month: `${Y}-08`, dryRun: true }, ...w.actor });
      expect(bulk.status).toBe(200);
      expect([...bulk.body.items, ...bulk.body.skippedItems].filter((i: { assetId: string }) => i.assetId === id)).toEqual([]);
      expect((await disposeFixedAssetInTx(tx, input)).posted).toEqual([]);

      // An old row without a date or an amount goes back to exactly that.
      await cancelDisposalInTx(tx, id, trail, { restoreTo: { disposalDate: null, disposalAmount: null } });
      expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'Disposed', disposalDate: null, disposalAmount: null });
      // Dated on the disposal day itself it is still a catch-up.
      await disposeFixedAssetInTx(tx, { ...input, catchUp: { journalDate: D } });
      expect(await gl(tx, w)).toEqual([0, 0, -10, 50, 0]);
      await cancelRefused(tx, w, id);
    });
  }, 120_000);

  it('months posted after the disposal date leave the books with it, in an open year and in a closed one', async () => {
    await inWorld(`${NEXT}-03-20`, async (tx, w) => {
      const D = `${Y}-06-20`;
      const between = `${Y}-08-31`; // the first machine is out of the books, the second is not
      const before = await registerDifferences(tx, between, ['assets']);
      const [open, closed] = [await machine(tx, w, 6), await machine(tx, w, 6)]; // July was posted too
      for (const { id } of [open, closed]) await disposeOldWay(tx, id, D, 50 * JT);

      // July's journal is dated 1 July: a journal before it would leave July on the contra account.
      const early = catchUpInput(w, open.id, { disposalDate: D, catchUp: { journalDate: `${Y}-06-30` } });
      expect(await refused(tx, () => disposeFixedAssetInTx(tx, early), DISPOSAL_BEFORE_POSTED_DEPRECIATION)).toContain(`${Y}-07`);

      const first = await disposeFixedAssetInTx(tx, { ...early, catchUp: { journalDate: `${Y}-07-01` } });
      expect(first.posted).toEqual([]);
      expect([first.accumulated, first.gainLoss].map(Number)).toEqual([60 * JT, 10 * JT]);
      expect(await gl(tx, w)).toEqual([100, -60, -10, 50, 0]);

      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: w.now } });
      const second = await disposeFixedAssetInTx(tx, catchUpInput(w, closed.id, {
        disposalDate: D, catchUp: { journalDate: `${NEXT}-01-10`, gainLossAccountId: w.retained.id },
      }));
      expect([second.accumulated, second.gainLoss].map(Number)).toEqual([60 * JT, 10 * JT]);
      expect(await gl(tx, w)).toEqual([0, 0, -10, 100, 10]);
      // The true disposal date stays on both, and the register holds the second machine until its journal.
      for (const { id } of [open, closed]) expect((await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).disposalDate).toEqual(new Date(D));
      await assertRegistersMatchGl(tx, between, { registers: ['assets'], before });
      expect(await gl(tx, w, between)).toEqual([100, -60, -10, 50, 0]);
    });
  }, 120_000);

  it('the year of the disposal is closed: a journal of today against retained earnings', async () => {
    const today = `${NEXT}-03-20`;
    await inWorld(today, async (tx, w) => {
      const D = `${Y}-06-10`;
      // Two machines with no month posted (February to June are owed), and one confirmed after its disposal,
      // so in the register from the opening day of the open year only.
      const [asked, caughtUp] = [await machine(tx, w, 0), await machine(tx, w, 0)];
      await postReportJournal(tx, w, { at: `${NEXT}-01-01`, lines: [
        { accountId: w.registers.fixedAsset.id, debit: 100 * JT }, { accountId: w.registers.accumulated.id, credit: 60 * JT }, { accountId: w.accounts.capital.id, credit: 40 * JT },
      ] });
      const confirmed = await createAsset(tx, w, assetAccounts(w), {
        acquired: `${Y - 1}-01-15`, cost: 100 * JT, source: 'OPENING', opening: { asOf: `${NEXT}-01-01`, accumulated: 60 * JT },
      });
      for (const { id } of [asked, caughtUp, confirmed]) await disposeOldWay(tx, id, D, 50 * JT);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: w.now } });
      const input = (id: string) => catchUpInput(w, id, { disposalDate: D, catchUp: { journalDate: today, gainLossAccountId: w.retained.id } });

      const sold = await disposeFixedAssetInTx(tx, input(confirmed.id));
      expect(sold.gainLoss.toNumber()).toBe(10 * JT);
      expect(await linesOf(tx, sold.journalEntryId)).toContainEqual([w.retained.id, 0, 10 * JT]);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: sold.journalEntryId } })).date).toEqual(new Date(today));
      expect(await gl(tx, w)).toEqual([200, 0, 0, 50, 10]);

      const question = await refused(tx, () => disposeFixedAssetInTx(tx, input(asked.id)), DISPOSAL_HAS_ARREARS);
      expect(question).toContain('5 bulan penyusutan');
      expect((await disposeFixedAssetInTx(tx, { ...input(asked.id), acknowledgeUnposted: true })).gainLoss.toNumber()).toBe(-50 * JT);

      // Caught up first (journals of 1 January, after the disposal date): book value 50, nothing left to book.
      const owed = await tx.depreciationEntry.findMany({ where: { fixedAssetId: caughtUp.id, periodDate: { lte: new Date(D) } } });
      await postDepreciationArrearsInTx(tx, { assetId: caughtUp.id, entryIds: owed.map((e) => e.id), counter: 'RETAINED_EARNINGS', actorId: w.userId, now: w.now, allowDisposed: true });
      const last = await disposeFixedAssetInTx(tx, input(caughtUp.id));
      expect([last.accumulated, last.gainLoss].map(Number)).toEqual([50 * JT, 0]);
      expect(await linesOf(tx, last.journalEntryId)).toHaveLength(3);

      // 10 gain less 50 loss less 50 of arrears; the open year's result does not move.
      expect(await gl(tx, w)).toEqual([0, 0, 0, 150, -90]);
      // Active again, this machine would be depreciated in the open year and could not be disposed of in the closed one.
      await cancelRefused(tx, w, asked.id);
    });
  }, 120_000);

  it('refuses an asset that needs no catch-up, an unconfirmed one, and dates or accounts that do not fit', async () => {
    await inWorld(`${NEXT}-03-20`, async (tx, w) => {
      const { id } = await machine(tx, w, 6); // up to July
      const D = `${Y}-07-20`;
      const attempt = (catchUp: DisposeFixedAssetInput['catchUp'], over: Partial<DisposeFixedAssetInput> = {}) =>
        () => disposeFixedAssetInTx(tx, catchUpInput(w, id, { disposalDate: D, catchUp, ...over }));
      const ok = { journalDate: `${NEXT}-01-10` };

      await refused(tx, attempt(ok), DISPOSAL_NOT_CATCH_UP); // still Active
      await disposeOldWay(tx, id, D, 0);
      await refused(tx, attempt({ journalDate: `${Y}-07-19` }), DISPOSAL_DATE_INVALID);
      await refused(tx, attempt({ journalDate: `${NEXT}-03-21` }), DISPOSAL_DATE_INVALID);
      await refused(tx, attempt(ok, { disposalDate: `${Y}-01-14` }), DISPOSAL_DATE_INVALID);
      await refused(tx, attempt({ ...ok, gainLossAccountId: w.accounts.cash.id }), ACCOUNT_ROOT_TYPE);
      await refused(tx, attempt(ok, { proceedsAccountId: w.registers.guarantee.id }), ACCOUNT_CONTROL);
      await tx.fixedAsset.update({ where: { id }, data: { acquisitionSource: 'LEGACY' } });
      await refused(tx, attempt(ok), ASSET_LEGACY_UNCONFIRMED);
      await tx.fixedAsset.update({ where: { id }, data: { acquisitionSource: 'NEW_JOURNAL' } });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: w.now } });
      await refused(tx, attempt({ journalDate: `${Y}-09-30` }), PERIOD_CLOSED);

      const done = await disposeFixedAssetInTx(tx, catchUpInput(w, id, { disposalDate: D, catchUp: ok }));
      expect(done.gainLoss.toNumber()).toBe(10 * JT); // on 8.6: no other account was given
      expect(await gl(tx, w)).toEqual([0, 0, -10, 50, 0]);
    });
  }, 120_000);
});

d('the EAM asset of a fixed asset', () => {
  it('RETIRED and LOST wait for the disposal of the linked fixed asset, single and bulk', async () => {
    await inWorld(`${Y}-07-20`, async (tx, w) => {
      const key = Date.now().toString(36).toUpperCase();
      const category = await tx.gaAssetCategory.create({ data: { code: `IT-A3B-${key}`, name: 'IT-A3B' } });
      const branch = await tx.gaBranch.create({ data: { code: `IT-A3B-${key}`, name: 'IT-A3B' } });
      const eam = async (n: number, over: { status?: 'RETIRED'; condition?: 'POOR' } = {}) =>
        (await tx.gaAsset.create({ data: { code: `IT-A3B-${n}-${key}`, name: `IT-A3B ${n}`, categoryId: category.id, branchId: branch.id, ...over } })).id;
      const [one, two, free, old] = [await eam(1, { condition: 'POOR' }), await eam(2), await eam(3), await eam(4, { status: 'RETIRED' })];
      const assets = [await machine(tx, w, 6), await machine(tx, w, 6), await machine(tx, w, 6)];
      for (const [i, gaAssetId] of [one, two, old].entries()) await tx.fixedAsset.update({ where: { id: assets[i].id }, data: { gaAssetId } });

      const put = (id: string, body: unknown) => callRoute(gaAssetsRouter, 'put', '/:id', { params: { id }, body, ...w.actor });
      const bulk = (ids: string[], data: unknown) => callRoute(gaAssetsRouter, 'patch', '/bulk/update', { body: { ids, data }, ...w.actor });
      const statusOf = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await tx.gaAsset.findUniqueOrThrow({ where: { id } })).status));

      for (const status of ['RETIRED', 'LOST']) {
        const r = await put(one, { status });
        expect(r).toMatchObject({ status: 400, body: { code: GA_ASSET_HAS_ACTIVE_FIXED_ASSET } });
        expect(r.body.error).toContain(`IT-A3B-1-${key}`);
        expect(r.body.error).toContain(assets[0].assetNumber);
        expect(translateMessage(r.body.error, 'en')).toContain('Dispose of the fixed asset first');
        expect((await bulk([free, one, two], { status })).body.code).toBe(GA_ASSET_HAS_ACTIVE_FIXED_ASSET);
      }
      expect(await statusOf(one, two, free)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);

      // Everything else stays possible, and an edit keeps the status and the condition it does not send.
      expect((await put(one, { status: 'IN_REPAIR' })).status).toBe(200);
      expect((await put(one, { location: 'Gudang 2' })).status).toBe(200);
      expect(await tx.gaAsset.findUniqueOrThrow({ where: { id: one } })).toMatchObject({ status: 'IN_REPAIR', condition: 'POOR', location: 'Gudang 2' });
      expect((await put(free, { status: 'LOST' })).status).toBe(200);
      // Retired before this rule: its other fields can be saved, another write-off status cannot.
      expect((await put(old, { status: 'RETIRED', notes: 'Rusak' })).status).toBe(200);
      expect((await put(old, { status: 'LOST' })).body.code).toBe(GA_ASSET_HAS_ACTIVE_FIXED_ASSET);

      expect(await bulk([free], { status: 'SOLD' })).toMatchObject({ status: 400, body: { error: 'Status tidak valid.' } });
      expect(await bulk([free], { status: null })).toMatchObject({ status: 400, body: { error: 'Status tidak valid.' } });
      expect(await bulk([free], { condition: 'NEW' })).toMatchObject({ status: 400, body: { error: 'Kondisi tidak valid.' } });
      expect((await bulk([free], { location: null })).body).toEqual({ updated: 1 });

      for (const { id } of assets.slice(0, 2)) {
        const r = await callRoute(fixedAssetsRouter, 'post', '/:id/dispose', { params: { id }, body: { disposalDate: `${Y}-07-20`, kind: 'SCRAP', notes: 'Rusak berat' }, ...w.actor });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      expect((await put(one, { status: 'RETIRED' })).status).toBe(200);
      expect((await bulk([one, two, free], { status: 'LOST' })).body).toEqual({ updated: 3 });
      expect(await statusOf(one, two, free)).toEqual(['LOST', 'LOST', 'LOST']);
    });
  }, 120_000);
});
