/**
 * E8-R1 (PR-10.A1): one depreciation posting function (services/assets/fixedAssetPosting.ts) behind the
 * single post, the bulk run and the arrears of closed months. Fixture years 2436-2437 (2435 = a year
 * without a fiscal year). The clock is set per test: nothing is posted before its month.
 *
 * - Two requests for one 1.2 million row: one journal, register and GL 1.2 million; two assets at once:
 *   two numbers; runs of different months over the same accounts: no deadlock.
 * - Months post in order; a locked month goes to the first open day of the same year and does not block
 *   the close; a month of a closed or missing year holds nothing back and is caught up against retained
 *   earnings, after a confirmation when the year is missing, and can be un-posted out of order; a lock up
 *   to the year end refuses the months of that year only, while the year is open.
 * - A month before the stored cut-over date may be in the opening balance: not posted the ordinary way,
 *   holds nothing back (not even the close), and arrears need a confirmation, whether its year is open or closed.
 * - Rows a bulk run holds back are reported and the rest is posted; the dry run says the same.
 *
 * Rollback transactions, except the parallel tests, which commit a fiscal year and delete it again.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

/** Routes run on the rollback transaction while `tx` is set, otherwise on the real client (parallel tests). */
const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
vi.mock('../../lib/prisma', () => {
  const rollback = txPrismaProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        if (state.tx || !state.client) return (rollback as unknown as Record<string, unknown>)[key];
        const value = (state.client as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(state.client) : value;
      },
    }),
  };
});

import fixedAssetsRouter from '../../routes/fixedAssets';
import { storedBody } from '../../middleware/idempotency';
import fiscalYearsRouter from '../../routes/fiscalYears';
import { createFixedAssetInTx } from '../../services/assets/fixedAssetCreate';
import {
  DEPRECIATION_AMOUNT_INVALID, DEPRECIATION_MAY_BE_IN_OPENING, DEPRECIATION_NOT_ARREARS, DEPRECIATION_NOT_NEXT, DEPRECIATION_PERIOD_CLOSED,
  postDepreciationArrearsInTx, postDepreciationEntriesInTx,
} from '../../services/assets/fixedAssetPosting';
import { DEPRECIATION_ENTRY_NOT_FOUND, DEPRECIATION_NOT_LAST, FIXED_ASSET_NOT_ACTIVE } from '../../services/fixedAssetDepreciationCancel';
import { ACCOUNT_INACTIVE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { invalidatePermissionCache } from '../../services/permissionService';
import { setPeriodLockInTx } from '../../services/periodLock';
import { systemAccounts } from '../../services/systemAccounts';
import { STALE_STATUS } from '../../utils/cancelClaim';
import { PERIOD_LOCKED } from '../../utils/periodGuard';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createRegisterWorld, mapRegisterRole, registerAsset, type RegisterWorld, depreciateFromNextMonth } from '../helpers/registerFixture';
import { assertReportsAgree, leaf, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2436;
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

/** 10:00 WIB on a day; only the Date clock moves, so transaction timeouts keep working. */
const clockAt = (day: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day}T03:00:00Z`));
};

interface World extends RegisterWorld { next: { id: string }; retained: string; actor: { userId: string; role: string } }

async function inWorld(today: string, fn: (tx: Tx, w: World) => Promise<void>) {
  clockAt(today);
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      const retained = (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id;
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', retained);
      await fn(tx, {
        ...base, retained, next: await createFiscalYear(tx, { year: NEXT }),
        actor: await createCapUser(tx, [], { superAdmin: true }),
      });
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

const accountsOf = (w: RegisterWorld) => ({
  assetAccountId: w.registers.fixedAsset.id,
  depreciationAccountId: w.registers.depreciationExpense.id,
  accumulatedDepAccountId: w.registers.accumulated.id,
});
const call = (w: World, path: string, body: unknown, id?: string): Promise<RouteResult> =>
  callRoute(fixedAssetsRouter, 'post', path, { body, params: id ? { id } : {}, ...w.actor });
const postOne = (w: World, id: string, entryId: string) => call(w, '/:id/depreciate', { entryId }, id);
const importAssets = (w: World, assets: unknown[]) =>
  call(w, '/import', { acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, assets });
const bulk = (w: World, month: string, dryRun = false) => call(w, '/depreciate-bulk', { month, dryRun });
const lock = (tx: Tx, w: World, lockDate: string | null) => setPeriodLockInTx(tx, { lockDate, reason: 'Uji penyusutan', userId: w.userId });

/** Unposted rows the close checklist counts for the year. */
async function unpostedAtClose(w: World, fiscalYearId: string): Promise<number> {
  const list = await callRoute(fiscalYearsRouter, 'get', '/:id/close-checklist', { params: { id: fiscalYearId }, ...w.actor });
  expect(list.status, JSON.stringify(list.body)).toBe(200);
  return list.body.checks.find((c: { id: string }) => c.id === 'depreciation-unposted').count;
}

/** Schedule rows by month ('2436-02' -> entry id). */
async function schedule(tx: Tx, assetId: string): Promise<Record<string, string>> {
  const rows = await tx.depreciationEntry.findMany({ where: { fixedAssetId: assetId } });
  return Object.fromEntries(rows.map((r) => [r.periodDate.toISOString().slice(0, 7), r.id]));
}
const journalOf = async (tx: Tx, entryId: string) =>
  (await tx.depreciationEntry.findUniqueOrThrow({ where: { id: entryId }, include: { journalEntry: { include: { items: true } } } })).journalEntry;
const dayOf = async (tx: Tx, entryId: string) => (await journalOf(tx, entryId))?.date.toISOString().slice(0, 10) ?? null;
const gl = async (tx: Tx, accountId: string, asOf: string) =>
  Number((await accountBalancesAsOf(tx, asOf, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

/** 1.2 million a month from the month after `day`, without the fiscal-year check of POST /fixed-assets. */
async function oldAsset(tx: Tx, w: World, day: string, months: number) {
  const { id } = await createFixedAssetInTx(tx, {
    name: 'IT-A1 Mesin lama', category: 'IT-A1', acquisitionCost: months * 1.2 * JT, usefulLifeMonths: months, salvageValue: 0, ...accountsOf(w),
  }, { assetNumber: `IT-A1-${Math.random().toString(36).slice(2, 10)}`, acquisitionDay: day, fiscalYearId: w.fy.id, createdBy: w.userId, start: 'NEXT_MONTH' });
  return id;
}

d('month rule', () => {
  it('months post in order; a refusal names the month, writes nothing, and the dry run agrees with the run', async () => {
    await inWorld(`${Y}-12-20`, async (tx, w) => {
      const { id } = await registerAsset(w, { day: `${Y}-01-31`, cost: 3.6 * JT, months: 3 });
      const other = await registerAsset(w, { day: `${Y}-02-10`, cost: 1.2 * JT, months: 1 });
      const e = await schedule(tx, id);
      const journals = () => tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } });
      const acquisitions = await journals();

      const march = await postOne(w, id, e[`${Y}-03`]);
      expect(march).toMatchObject({ status: 400, body: { code: DEPRECIATION_NOT_NEXT } });
      expect(march.body.error).toBe(`Penyusutan ${Y}-02 belum diposting. Posting bulan itu dulu, baru ${Y}-03.`);

      const dry = await bulk(w, `${Y}-03`, true);
      expect(dry.body).toMatchObject({
        posted: 0, dryRun: true, totalAmount: 1.2 * JT, items: [{ assetId: other.id, journalDate: `${Y}-03-01` }],
        skipped: 1, skippedItems: [{ assetId: id, code: DEPRECIATION_NOT_NEXT }],
      });
      expect(await journals()).toBe(acquisitions);

      const run = await bulk(w, `${Y}-03`);
      expect(run.body).toMatchObject({
        posted: 1, totalAmount: 1.2 * JT, jeNumbers: [`DEP-${Y}03-0001`], items: [{ assetId: other.id }], skipped: 1, skippedItems: [{ assetId: id }],
      });
      expect(run.body.message).toContain('1 entry dilewati');

      expect((await postOne(w, id, e[`${Y}-02`])).body).toMatchObject({ success: true, entryNumber: `DEP-${Y}02-0001`, journalDate: `${Y}-02-01` });
      expect((await bulk(w, `${Y}-03`)).body).toMatchObject({ posted: 1, skipped: 0, skippedItems: [] });
      expect(await journalOf(tx, e[`${Y}-03`])).toMatchObject({ sourceType: 'DEPRECIATION', sourceKey: `DEPRECIATION:${e[`${Y}-03`]}`, entryNumber: `DEP-${Y}03-0002` });
      expect(await gl(tx, w.registers.depreciationExpense.id, `${Y}-12-31`)).toBe(3.6 * JT);
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  });

  it('locked up to the end of February (29 days in 2436) with February left: February goes to 1 March, March follows, the close is not blocked', async () => {
    await inWorld(`${Y}-03-20`, async (tx, w) => {
      const { id } = await registerAsset(w, { day: `${Y}-01-15`, cost: 2.4 * JT, months: 2 });
      const e = await schedule(tx, id);
      await lock(tx, w, `${Y}-02-29`);

      expect((await postOne(w, id, e[`${Y}-03`])).body.code).toBe(DEPRECIATION_NOT_NEXT);
      expect((await bulk(w, `${Y}-02`)).body).toMatchObject({ posted: 1, items: [{ journalDate: `${Y}-03-01` }] });
      expect(await dayOf(tx, e[`${Y}-02`])).toBe(`${Y}-03-01`);
      expect((await journalOf(tx, e[`${Y}-02`]))!.narration).toContain(`${Y}-02 (periode asal ${Y}-02-01)`);
      expect((await postOne(w, id, e[`${Y}-03`])).status).toBe(200);

      expect(await unpostedAtClose(w, w.fy.id)).toBe(0);
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  });

  it('a lock up to 31 December refuses December while the year is open, with or without a next year, and holds no later month back', async () => {
    await inWorld(`${NEXT}-02-10`, async (tx, w) => {
      const { id } = await registerAsset(w, { day: `${Y}-11-15`, cost: 2.4 * JT, months: 2 });
      const e = await schedule(tx, id);
      await lock(tx, w, `${Y}-12-31`);
      const refused = async () => {
        const r = await postOne(w, id, e[`${Y}-12`]);
        expect(r).toMatchObject({ status: 400, body: { code: PERIOD_LOCKED } });
        expect(r.body.error).toContain('memundurkan kunci');
      };
      await tx.fiscalYear.delete({ where: { id: w.next.id } });
      await refused();
      await createFiscalYear(tx, { year: NEXT });
      await refused();
      expect((await bulk(w, `${NEXT}-01`)).body).toMatchObject({ posted: 1, skipped: 0, items: [{ journalDate: `${NEXT}-01-01` }] });
      expect(await unpostedAtClose(w, w.fy.id)).toBe(1);

      await lock(tx, w, `${Y}-11-30`);
      expect((await postOne(w, id, e[`${Y}-12`])).body).toMatchObject({ success: true, journalDate: `${Y}-12-01` });
      expect(await unpostedAtClose(w, w.fy.id)).toBe(0);
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  });

  it('months of a closed and of a missing year hold nothing back; arrears book them against retained earnings', async () => {
    await inWorld(`${NEXT}-03-10`, async (tx, w) => {
      const id = await oldAsset(tx, w, `${Y - 1}-10-15`, 16); // Nov 2435 .. Feb 2437
      const e = await schedule(tx, id);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: new Date() } });

      for (const month of [`${Y - 1}-11`, `${Y}-05`]) {
        expect(await postOne(w, id, e[month])).toMatchObject({ status: 400, body: { code: DEPRECIATION_PERIOD_CLOSED } });
      }
      expect((await bulk(w, `${NEXT}-01`)).body).toMatchObject({ posted: 1, skipped: 0 });

      const arrears = (entryIds: string[], over: Record<string, unknown> = {}, as = w.actor) =>
        callRoute(fixedAssetsRouter, 'post', '/:id/depreciation/arrears', {
          params: { id }, body: { entryIds, reason: 'Terlewat sebelum tutup buku', ...over }, ...as,
        });
      expect((await arrears([e[`${Y}-05`]], {}, await createCapUser(tx, ['doc.cancel']))).status).toBe(403);
      expect((await arrears([e[`${Y}-05`]], { reason: '' })).status).toBe(400);
      expect((await arrears([e[`${Y}-05`], e[`${NEXT}-02`]])).body.code).toBe(DEPRECIATION_NOT_ARREARS);
      expect(await gl(tx, w.retained, `${NEXT}-12-31`)).toBe(0);

      // Without a fiscal year the month may already be in the opening balance: refused until confirmed.
      const both = [e[`${Y}-05`], e[`${Y - 1}-11`]];
      const unconfirmed = await arrears(both);
      expect(unconfirmed).toMatchObject({ status: 409, body: { code: DEPRECIATION_MAY_BE_IN_OPENING } });
      expect(unconfirmed.body.error).toContain(`${Y - 1}-11`);
      expect(await gl(tx, w.retained, `${NEXT}-12-31`)).toBe(0);

      const done = await arrears(both, { confirmNotInOpening: true });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body).toMatchObject({ posted: 2, totalAmount: 2.4 * JT, jeNumbers: [`DEP-${NEXT}01-0002`, `DEP-${NEXT}01-0003`] });
      const journal = await journalOf(tx, e[`${Y - 1}-11`]);
      expect(journal!.date.toISOString().slice(0, 10)).toBe(`${NEXT}-01-01`);
      expect(journal!.narration).toContain('Terlewat sebelum tutup buku');
      expect(journal!.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)])).toEqual(expect.arrayContaining([
        [w.retained, 1.2 * JT, 0], [w.registers.accumulated.id, 0, 1.2 * JT],
      ]));
      expect((await arrears([e[`${Y}-05`]])).body.code).toBe(STALE_STATUS);
      expect((await arrears([e[`${Y}-06`]], { counter: 'EXPENSE' })).status).toBe(200);

      const asset = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
      expect([Number(asset.accumulatedDepreciation), Number(asset.bookValue)]).toEqual([4.8 * JT, 14.4 * JT]);
      expect(await gl(tx, w.registers.accumulated.id, `${NEXT}-12-31`)).toBe(-4.8 * JT);
      expect(await gl(tx, w.registers.depreciationExpense.id, `${NEXT}-12-31`)).toBe(2.4 * JT);
      await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
    });
  });

  it('open year before the stored cut-over: its months are refused, hold neither January nor the close back, and are caught up only when confirmed', async () => {
    await inWorld(`${NEXT}-03-10`, async (tx, w) => {
      const id = await oldAsset(tx, w, `${Y}-10-15`, 4); // Nov 2436 .. Feb 2437
      const e = await schedule(tx, id);
      const [nov, dec, jan] = [`${Y}-11`, `${Y}-12`, `${NEXT}-01`];
      expect((await postOne(w, id, e[jan])).body.code).toBe(DEPRECIATION_NOT_NEXT); // no cut-over that late yet
      expect(await unpostedAtClose(w, w.fy.id)).toBe(2);
      await setCutoverDay(tx, `${NEXT}-01-01`);

      const refused = await postOne(w, id, e[dec]);
      expect(refused).toMatchObject({ status: 400, body: { code: DEPRECIATION_MAY_BE_IN_OPENING } });
      expect(refused.body.error).toContain(`Bulan ${dec} sebelum tanggal saldo awal (${NEXT}-01-01)`);
      expect((await bulk(w, dec)).body).toMatchObject({ posted: 0, skipped: 1, skippedItems: [{ code: DEPRECIATION_MAY_BE_IN_OPENING }] });
      expect((await bulk(w, jan)).body).toMatchObject({ posted: 1, skipped: 0, items: [{ journalDate: `${NEXT}-01-01` }] });
      expect(await gl(tx, w.registers.accumulated.id, `${NEXT}-12-31`)).toBe(-1.2 * JT);
      expect(await unpostedAtClose(w, w.fy.id)).toBe(0);
      expect(await unpostedAtClose(w, w.next.id)).toBe(1); // February

      // Never charged after all: confirmed, it is booked in its own open year and un-posted in any order.
      const arrears = (month: string, over: Record<string, unknown> = {}) =>
        call(w, '/:id/depreciation/arrears', { entryIds: [e[month]], reason: 'Belum ada di saldo awal', ...over }, id);
      expect(await arrears(nov)).toMatchObject({ status: 409, body: { code: DEPRECIATION_MAY_BE_IN_OPENING } });
      expect((await arrears(`${NEXT}-02`, { confirmNotInOpening: true })).body.code).toBe(DEPRECIATION_NOT_ARREARS);
      expect((await arrears(nov, { confirmNotInOpening: true })).body).toMatchObject({ posted: 1, items: [{ journalDate: `${nov}-01` }] });
      expect(await gl(tx, w.registers.accumulated.id, `${Y}-12-31`)).toBe(-1.2 * JT);
      const undone = await callRoute(fixedAssetsRouter, 'post', '/:id/depreciation/:entryId/cancel', {
        params: { id, entryId: e[nov] }, body: { reason: 'Ternyata ada di saldo awal' }, ...w.actor,
      });
      expect(undone.status, JSON.stringify(undone.body)).toBe(200);

      // The same month in a closed year: skipped as closed, and arrears still ask first.
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: new Date() } });
      expect((await postOne(w, id, e[dec])).body.code).toBe(DEPRECIATION_PERIOD_CLOSED);
      expect(await arrears(dec)).toMatchObject({ status: 409, body: { code: DEPRECIATION_MAY_BE_IN_OPENING } });
      expect((await arrears(dec, { confirmNotInOpening: true })).body).toMatchObject({ posted: 1, items: [{ journalDate: `${NEXT}-01-01` }] });
      expect(await gl(tx, w.registers.accumulated.id, `${NEXT}-12-31`)).toBe(-2.4 * JT);
      await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
    });
  });

  it('arrears are un-posted while later months stay posted, also after their year is opened again; ordinary months keep the order', async () => {
    await inWorld(`${NEXT}-03-10`, async (tx, w) => {
      const id = await oldAsset(tx, w, `${Y}-10-15`, 4); // Nov 2436 .. Feb 2437
      const e = await schedule(tx, id);
      const setClosed = (isClosed: boolean) => tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed, closedAt: isClosed ? new Date() : null } });
      const cancel = (month: string) => callRoute(fixedAssetsRouter, 'post', '/:id/depreciation/:entryId/cancel', {
        params: { id, entryId: e[month] }, body: { reason: 'Salah akun lawan' }, ...w.actor,
      });
      const figures = async () => {
        const asset = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
        const balanceOf = (accountId: string) => gl(tx, accountId, `${NEXT}-12-31`);
        return {
          accumulated: Number(asset.accumulatedDepreciation), book: Number(asset.bookValue), accumGl: await balanceOf(w.registers.accumulated.id),
          expenseGl: await balanceOf(w.registers.depreciationExpense.id), retainedGl: await balanceOf(w.retained),
        };
      };
      await setClosed(true);
      for (const month of [`${NEXT}-01`, `${NEXT}-02`]) expect((await postOne(w, id, e[month])).status).toBe(200);
      const before = await figures();
      expect(before).toMatchObject({ accumulated: 2.4 * JT, accumGl: -2.4 * JT, expenseGl: 2.4 * JT, retainedGl: 0 });

      for (const [counter, reopened] of [['EXPENSE', false], ['RETAINED_EARNINGS', true]] as const) {
        const done = await call(w, '/:id/depreciation/arrears', { entryIds: [e[`${Y}-12`]], counter, reason: 'Terlewat' }, id);
        expect(done.status, JSON.stringify(done.body)).toBe(200);
        expect(await figures()).toMatchObject({ accumulated: 3.6 * JT, accumGl: -3.6 * JT });
        if (reopened) await setClosed(false);
        const undone = await cancel(`${Y}-12`);
        expect(undone, JSON.stringify(undone.body)).toMatchObject({ status: 200, body: { entryNumber: done.body.jeNumbers[0], amount: 1.2 * JT } });
        expect(await figures()).toEqual(before);
      }
      expect((await cancel(`${NEXT}-01`)).body.code).toBe(DEPRECIATION_NOT_LAST);
      await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
    });
  });
});

d('refusals and numbers', () => {
  it('a disposed asset, a row of another asset, an old zero row and an inactive account', async () => {
    await inWorld(`${Y}-12-20`, async (tx, w) => {
      const make = async () => {
        const { id } = await registerAsset(w, { day: `${Y}-01-10`, cost: 2.4 * JT, months: 2 });
        return { id, e: await schedule(tx, id) };
      };
      const [disposed, zero, broken, good] = [await make(), await make(), await make(), await make()];
      const feb = `${Y}-02`;
      expect((await postOne(w, good.id, disposed.e[feb])).body.code).toBe(DEPRECIATION_ENTRY_NOT_FOUND);

      await tx.fixedAsset.update({ where: { id: disposed.id }, data: { status: 'Disposed', disposalDate: new Date(`${Y}-02-01`) } });
      expect(await postOne(w, disposed.id, disposed.e[feb])).toMatchObject({ status: 400, body: { code: FIXED_ASSET_NOT_ACTIVE } });
      const arrears = { assetId: disposed.id, entryIds: [disposed.e[feb]], counter: 'RETAINED_EARNINGS', actorId: w.userId, now: new Date() } as const;
      await expect(postDepreciationArrearsInTx(tx, arrears)).rejects.toMatchObject({ code: FIXED_ASSET_NOT_ACTIVE });
      await expect(postDepreciationArrearsInTx(tx, { ...arrears, allowDisposed: true })).rejects.toMatchObject({ code: DEPRECIATION_NOT_ARREARS });

      await tx.depreciationEntry.update({ where: { id: zero.e[feb] }, data: { amount: 0 } });
      const inactive = await leaf(tx, 'SUSUT-LAMA', 'EXPENSE', 'OPERATING_EXPENSE', 'OPERATING');
      await tx.account.update({ where: { id: inactive.id }, data: { isActive: false } });
      await tx.fixedAsset.update({ where: { id: broken.id }, data: { depreciationAccountId: inactive.id } });

      const run = await bulk(w, feb);
      expect(run.body).toMatchObject({ posted: 1, items: [{ assetId: good.id }], skipped: 2 });
      expect(Object.fromEntries(run.body.skippedItems.map((s: { assetId: string; code: string }) => [s.assetId, s.code]))).toEqual({
        [zero.id]: DEPRECIATION_AMOUNT_INVALID, [broken.id]: ACCOUNT_INACTIVE,
      });
      expect((await postOne(w, zero.id, zero.e[`${Y}-03`])).status).toBe(200); // the zero row holds nothing back
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  });

  it('FA and DEP numbers follow their month and stay unique after another journal is deleted', async () => {
    await inWorld(`${Y}-06-15`, async (tx, w) => {
      const created = await registerAsset(w, { day: `${Y}-01-10`, cost: 2.4 * JT, months: 2 });
      expect(created.assetNumber).toBe(`FA-${Y}06-0001`);
      const row = { name: 'IT-A1 Impor', category: 'IT-A1', acquisitionDate: `${Y}-01-05`, acquisitionCost: JT, usefulLifeMonths: 1, ...accountsOf(w) };
      const imported = await importAssets(w, [row, row]);
      expect(imported.body.created.map((a: { assetNumber: string }) => a.assetNumber)).toEqual([`FA-${Y}06-0002`, `FA-${Y}06-0003`]);

      const e = await schedule(tx, created.id);
      const stray = await tx.journalEntry.create({
        data: { entryNumber: `IT-A1-${Date.now()}`, date: new Date(`${Y}-01-02`), narration: 'IT-A1', status: 'Draft', fiscalYearId: w.fy.id, createdBy: w.userId },
      });
      expect((await bulk(w, `${Y}-02`)).body.posted).toBe(3);
      await tx.journalEntry.delete({ where: { id: stray.id } }); // count() + 1 would repeat a number now
      const march = await postOne(w, created.id, e[`${Y}-03`]);
      expect(march, JSON.stringify(march.body)).toMatchObject({ status: 200, body: { entryNumber: `DEP-${Y}03-0001` } });
      const numbers = (await tx.journalEntry.findMany({ where: { fiscalYearId: w.fy.id, sourceType: 'DEPRECIATION' }, orderBy: { entryNumber: 'asc' } })).map((j) => j.entryNumber);
      expect(numbers).toEqual([1, 2, 3].map((n) => `DEP-${Y}02-000${n}`).concat(`DEP-${Y}03-0001`));
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  });

  it('posts 300 assets in one run within 30 seconds', async () => {
    await inWorld(`${Y}-12-20`, async (tx, w) => {
      const row = { name: 'IT-A1 Massal', category: 'IT-A1', acquisitionDate: `${Y}-01-05`, acquisitionCost: 12 * JT, usefulLifeMonths: 12, ...accountsOf(w) };
      expect((await importAssets(w, Array.from({ length: 300 }, () => row))).body.count).toBe(300);
      const started = performance.now();
      const run = await bulk(w, `${Y}-02`);
      const seconds = (performance.now() - started) / 1000;
      expect(run.body).toMatchObject({ posted: 300, skipped: 0, totalAmount: 300 * JT });
      expect(new Set(run.body.jeNumbers).size).toBe(300);
      // A replay of this run (same Idempotency-Key) loses the rows, not what was posted.
      const replay = storedBody(run.body);
      expect(replay).toMatchObject({ posted: 300, totalAmount: 300 * JT, skipped: 0, message: run.body.message, truncated: true });
      expect(replay).toHaveProperty('jeNumbers', run.body.jeNumbers);
      expect(replay).not.toHaveProperty('items');
      expect(seconds).toBeLessThan(30);
      expect(await gl(tx, w.registers.accumulated.id, `${Y}-12-31`)).toBe(-300 * JT);
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  }, 180_000);
});

d('parallel posting (committed rows)', () => {
  it('one row twice, two assets at once, and runs of different months over the same accounts', async () => {
    clockAt(`${NEXT}-01-05`);
    state.client = prisma;
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
    const fy = await createFiscalYear(prisma as unknown as Tx, { year: Y });
    const key = Date.now().toString(36);
    const account = (rootType: 'ASSET' | 'EXPENSE', n: number) =>
      prisma.account.create({ data: { name: `IT-A1P ${n}`, accountNumber: `IT-A1P-${n}-${key}`, accountType: rootType, rootType } });
    const [cost, expense, accum] = [await account('ASSET', 1), await account('EXPENSE', 2), await account('ASSET', 3)];
    const assetIds: string[] = [];
    try {
      for (let i = 0; i < 6; i += 1) {
        const { id } = await prisma.$transaction((tx) => createFixedAssetInTx(tx, {
          name: `IT-A1P ${i}`, category: 'IT-A1P', acquisitionCost: 12 * 1.2 * JT, usefulLifeMonths: 12, salvageValue: 0,
          assetAccountId: cost.id, depreciationAccountId: expense.id, accumulatedDepAccountId: accum.id,
        }, { assetNumber: `IT-A1P-${i}-${key}`, acquisitionDay: `${Y}-01-31`, fiscalYearId: fy.id, createdBy: user.id, start: 'NEXT_MONTH' }));
        assetIds.push(id);
      }
      const entry = async (i: number, month: string) => (await schedule(prisma as unknown as Tx, assetIds[i]))[`${Y}-${month}`];
      const post = (i: number, entryId: string) =>
        callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', { params: { id: assetIds[i] }, body: { entryId }, userId: user.id });

      const twice = await entry(0, '02');
      const same = await Promise.all([post(0, twice), post(0, twice)]);
      expect(same.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(same.find((r) => r.status === 400)!.body.code).toBe(STALE_STATUS);
      expect(await prisma.journalEntry.count({ where: { fiscalYearId: fy.id } })).toBe(1);
      expect(Number((await prisma.fixedAsset.findUniqueOrThrow({ where: { id: assetIds[0] } })).accumulatedDepreciation)).toBe(1.2 * JT);
      expect(await gl(prisma as unknown as Tx, expense.id, `${Y}-12-31`)).toBe(1.2 * JT);

      const two = await Promise.all([post(1, await entry(1, '02')), post(2, await entry(2, '02'))]);
      expect(two.map((r) => r.status)).toEqual([200, 200]);
      expect(new Set(two.map((r) => r.body.entryNumber)).size).toBe(2);

      // Two runs of three months each, asked for in opposite order, over the same accounts.
      const ids = (i: number, months: string[]) => Promise.all(months.map((m) => entry(i, m)));
      const run = (entryIds: string[]) => prisma.$transaction(
        (tx) => postDepreciationEntriesInTx(tx, { entryIds, actorId: user.id, now: new Date() }), { timeout: 30_000, maxWait: 30_000 });
      const runs = await Promise.all([
        run([...await ids(3, ['02', '03', '04']), ...await ids(1, ['03'])]),
        run([...await ids(4, ['04', '03', '02']), ...await ids(2, ['03'])]),
        run(await ids(5, ['03', '02'])),
      ]);
      expect(runs.map((r) => [r.posted.length, r.skipped.length])).toEqual([[4, 0], [4, 0], [2, 0]]);

      const journals = await prisma.journalEntry.findMany({ where: { fiscalYearId: fy.id } });
      expect(new Set(journals.map((j) => j.entryNumber)).size).toBe(13);
      expect(await gl(prisma as unknown as Tx, accum.id, `${Y}-12-31`)).toBe(-13 * 1.2 * JT);
      expect(Number((await prisma.account.findUniqueOrThrow({ where: { id: accum.id } })).balance)).toBe(-13 * 1.2 * JT);
    } finally {
      await prisma.fixedAsset.deleteMany({ where: { id: { in: assetIds } } });
      await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.account.deleteMany({ where: { id: { in: [cost.id, expense.id, accum.id] } } });
      await prisma.fiscalYear.delete({ where: { id: fy.id } });
      state.client = null;
    }
  }, 120_000);
});
