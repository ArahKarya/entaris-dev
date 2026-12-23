/**
 * E8-R2 (PR-10.A8): core of scripts/repair/e10-depreciation-schedule.ts on schedules as the old code
 * wrote them (local month arithmetic without clamping, rows rounded one by one, rows of 0).
 * - acquired on 31 January: Mar, Mar, May, May becomes Feb, Mar, Apr, May; the plan writes nothing, a
 *   second apply changes nothing, one audit row per asset keeps the old and new values;
 * - posted entries do not move, and what is left posts through the real route with register = GL;
 * - one of two March entries posted: the other fills February, whichever number the backfill gave it;
 * - opening_accumulated survives the recalculation of the stored figures;
 * - salvage = cost: the rows of 0 go and the year-end check no longer counts them;
 * - a closed fiscal year, a month without one and a disposed asset are only reported; an asset posted
 *   after the plan is skipped.
 * Fixture years 2451 and 2452, everything in a rollback transaction; plans are limited to the fixture assets.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type FixedAsset } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree, createReportWorld, type ReportWorld } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, buyAsset, createAssetAccounts, depreciate, registerDifferences, type AssetAccounts, type RegisterSnapshot,
} from '../helpers/registerFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { closeChecks, closeCheckYear } from '../../services/fiscalYearClose';
import { assetRegisterAsOf } from '../../services/assets/assetRegisterAsOf';
import { applyDepreciationScheduleRepair, planDepreciationScheduleRepair } from '../../services/assets/depreciationScheduleRepair';
import fixedAssetsRouter from '../../routes/fixedAssets';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2451;
const JT = 1_000_000;
const APPROVER = 'Siti Akuntan';
const AS_OF = `${Y + 1}-12-31`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  // The posting route refuses a month that has not begun (10.A1), so today is just after the fixture year.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${Y + 1}-01-05T03:00:00Z`));
});

afterAll(async () => {
  vi.useRealTimers();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends ReportWorld {
  assetAccounts: AssetAccounts;
  before: RegisterSnapshot;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      try {
        const base = await createReportWorld(tx, Y);
        await createFiscalYear(tx, { year: Y + 1 });
        const assetAccounts = await createAssetAccounts(tx);
        await fn(tx, { ...base, assetAccounts, before: await registerDifferences(tx, AS_OF, ['assets']) });
      } finally {
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** An asset bought with a journal, with the schedule the old route wrote for it. */
async function oldAsset(tx: Tx, w: World, input: { acquired: string; cost: number; months: number; salvage?: number }): Promise<FixedAsset> {
  const { id } = await buyAsset(tx, w, w.assetAccounts, input);
  const salvage = input.salvage ?? 0;
  const [y, m, day] = input.acquired.split('-').map(Number);
  const monthly = (input.cost - salvage) / input.months;
  await tx.depreciationEntry.createMany({
    data: Array.from({ length: input.months }, (_, i) => {
      const rolled = new Date(Date.UTC(y, m + i, day));
      return {
        fixedAssetId: id, seq: i + 1, periodDate: new Date(Date.UTC(rolled.getUTCFullYear(), rolled.getUTCMonth(), 1)), amount: monthly.toFixed(2),
      };
    }),
  });
  return tx.fixedAsset.update({ where: { id }, data: { usefulLifeMonths: input.months, salvageValue: salvage } });
}

/** `2451-03 1000000.00` per entry, posted ones marked. */
async function scheduleOf(tx: Tx, assetId: string): Promise<string[]> {
  const rows = await tx.depreciationEntry.findMany({ where: { fixedAssetId: assetId }, orderBy: { seq: 'asc' } });
  return rows.map((e) => `${e.periodDate.toISOString().slice(0, 7)} ${e.amount.toFixed(2)}${e.isPosted ? ' posted' : ''}`);
}

async function postMonth(w: World, month: string): Promise<void> {
  const r = await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { body: { month }, userId: w.userId, role: 'Admin' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

const planOf = (tx: Tx, ...assets: FixedAsset[]) => planDepreciationScheduleRepair(tx, { assetIds: assets.map((a) => a.id) });
const actionsOf = async (tx: Tx, a: FixedAsset) => (await planOf(tx, a)).map((r) => r.action);
const auditsOf = (tx: Tx, a: FixedAsset) => tx.auditLog.findMany({ where: { entityType: 'FixedAsset', entityId: a.id, via: 'repair' } });

async function assertBooks(tx: Tx, w: World): Promise<void> {
  await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
  await assertRegistersMatchGl(tx, AS_OF, { registers: ['assets'], before: w.before });
}

d('depreciation schedule repair (E8-R2)', () => {
  it('31 January: Mar, Mar, May, May becomes Feb, Mar, Apr, May; the plan writes nothing, a second apply changes nothing', async () => {
    await inWorld(async (tx, w) => {
      const a = await oldAsset(tx, w, { acquired: `${Y}-01-31`, cost: 4 * JT, months: 4 });
      const old = [`${Y}-03 1000000.00`, `${Y}-03 1000000.00`, `${Y}-05 1000000.00`, `${Y}-05 1000000.00`];
      const stored = await tx.fixedAsset.findUniqueOrThrow({ where: { id: a.id } });
      const plan = await planOf(tx, a);
      expect(plan.map((r) => [r.action, r.seq, r.from, r.to])).toEqual([
        ['shift-month', 1, `${Y}-03-01`, `${Y}-02-01`],
        ['shift-month', 3, `${Y}-05-01`, `${Y}-04-01`],
      ]);
      await expect(applyDepreciationScheduleRepair(tx, plan, '  ')).rejects.toThrow('--apply needs --approved-by');
      expect(await scheduleOf(tx, a.id)).toEqual(old);
      expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id: a.id } })).toEqual(stored);
      expect(await auditsOf(tx, a)).toEqual([]);

      const result = await applyDepreciationScheduleRepair(tx, plan, ` ${APPROVER} `);
      expect(result).toEqual({ approvedBy: APPROVER, applied: [a.id], skipped: [] });
      expect(await scheduleOf(tx, a.id)).toEqual(['02', '03', '04', '05'].map((m) => `${Y}-${m} 1000000.00`));
      const audits = await auditsOf(tx, a);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        userId: a.createdBy, action: 'e10-depreciation-schedule',
        oldValues: { changes: [{ action: 'shift-month', seq: 1, value: `${Y}-03-01` }, { action: 'shift-month', seq: 3, value: `${Y}-05-01` }] },
        newValues: { approvedBy: APPROVER, changes: [{ seq: 1, value: `${Y}-02-01` }, { seq: 3, value: `${Y}-04-01` }] },
        viaMeta: { script: 'e10-depreciation-schedule', approvedBy: APPROVER },
      });

      const again = await planOf(tx, a);
      expect(again).toEqual([]);
      expect(await applyDepreciationScheduleRepair(tx, again, APPROVER)).toEqual({ approvedBy: APPROVER, applied: [], skipped: [] });
      expect(await auditsOf(tx, a)).toHaveLength(1);
      await assertBooks(tx, w);
    });
  });

  it('entries posted twice in March stay there and are reported; the rest is posted month by month, register = GL', async () => {
    await inWorld(async (tx, w) => {
      const a = await oldAsset(tx, w, { acquired: `${Y}-01-31`, cost: JT, months: 6 }); // 166666.67 a month: 0.02 too much
      await postMonth(w, `${Y}-03`);
      const plan = await planOf(tx, a);
      expect(plan.map((r) => [r.action, r.seq, r.from, r.to])).toEqual([
        ['fix-rounding', 6, '166666.67', '166666.65'],
        ['shift-month', 3, `${Y}-05-01`, `${Y}-04-01`],
        ['shift-month', 5, `${Y}-07-01`, `${Y}-06-01`],
        ['double-month', null, `${Y}-03-01`, null],
      ]);
      await applyDepreciationScheduleRepair(tx, plan, APPROVER);
      expect(await scheduleOf(tx, a.id)).toEqual([
        `${Y}-03 166666.67 posted`, `${Y}-03 166666.67 posted`,
        `${Y}-04 166666.67`, `${Y}-05 166666.67`, `${Y}-06 166666.67`, `${Y}-07 166666.65`,
      ]);
      expect(await actionsOf(tx, a)).toEqual(['double-month']);
      for (const month of ['04', '05', '06', '07']) await postMonth(w, `${Y}-${month}`);
      const done = await tx.fixedAsset.findUniqueOrThrow({ where: { id: a.id } });
      expect([done.accumulatedDepreciation.toFixed(2), done.bookValue.toFixed(2)]).toEqual(['1000000.00', '0.00']);
      await assertBooks(tx, w);
    });
  });

  it.each([1, 2])('the March entry with seq %i is posted: the other one goes to February and all months post once', async (postedSeq) => {
    await inWorld(async (tx, w) => {
      const a = await oldAsset(tx, w, { acquired: `${Y}-01-31`, cost: 4 * JT, months: 4 });
      const [first, second] = await tx.depreciationEntry.findMany({ where: { fixedAssetId: a.id, seq: { in: [1, 2] } }, orderBy: { seq: 'asc' } });
      const { id } = first;
      const r = await callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', { params: { id: a.id }, body: { entryId: id }, userId: w.userId, role: 'Admin' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      // The route posts in seq order; the seq backfill may have numbered the posted one of the two second.
      if (postedSeq === 2) {
        for (const [entryId, seq] of [[id, 0], [second.id, 1], [id, 2]] as const) await tx.depreciationEntry.update({ where: { id: entryId }, data: { seq } });
      }

      const plan = await planOf(tx, a);
      expect((await applyDepreciationScheduleRepair(tx, plan, APPROVER)).applied).toEqual([a.id]);
      expect(await scheduleOf(tx, a.id)).toEqual([
        `${Y}-02 1000000.00`, `${Y}-03 1000000.00 posted`, `${Y}-04 1000000.00`, `${Y}-05 1000000.00`,
      ]);
      expect(await tx.depreciationEntry.findUniqueOrThrow({ where: { id } })).toMatchObject({ seq: 2, isPosted: true });
      const [audit] = await auditsOf(tx, a);
      const swaps = (audit.newValues as { changes: Array<{ action: string; seq: number; value: string }> }).changes.filter((c) => c.action === 'swap-seq');
      expect(swaps.map((c) => [c.seq, c.value])).toEqual(postedSeq === 1 ? [[1, '2'], [2, '1']] : []);
      expect(await planOf(tx, a)).toEqual([]);

      for (const month of ['02', '04', '05']) await postMonth(w, `${Y}-${month}`);
      expect((await tx.fixedAsset.findUniqueOrThrow({ where: { id: a.id } })).bookValue.toFixed(2)).toBe('0.00');
      await assertBooks(tx, w);
    });
  });

  it('the stored figures are recalculated from opening_accumulated and the posted entries', async () => {
    await inWorld(async (tx, w) => {
      const a = await buyAsset(tx, w, w.assetAccounts, { acquired: `${Y}-01-15`, cost: 12 * JT });
      await tx.fixedAsset.update({ where: { id: a.id }, data: { usefulLifeMonths: 2, openingAccumulated: 10 * JT, openingAsOf: new Date(`${Y}-02-01`) } });
      await depreciate(tx, w, a, { period: `${Y}-02`, amount: JT });
      const { entryId } = await depreciate(tx, w, a, { period: `${Y}-03`, amount: JT });
      // March's journal was cancelled outside the asset module; the stored figures never had the opening.
      const march = await tx.depreciationEntry.findUniqueOrThrow({ where: { id: entryId } });
      await tx.journalEntry.update({ where: { id: march.journalEntryId! }, data: { status: 'Cancelled' } });
      expect((await planOf(tx, a)).map((r) => [r.action, r.seq, r.from, r.to])).toEqual([
        ['posted-without-journal', 2, `${Y}-03-01`, null],
        ['recompute-accumulated', null, '2000000.00', '11000000.00'],
        ['recompute-book-value', null, '10000000.00', '1000000.00'],
      ]);
      await applyDepreciationScheduleRepair(tx, await planOf(tx, a), APPROVER);
      const after = await tx.fixedAsset.findUniqueOrThrow({ where: { id: a.id } });
      expect([after.openingAccumulated, after.accumulatedDepreciation, after.bookValue].map((v) => v.toFixed(2)))
        .toEqual(['10000000.00', '11000000.00', '1000000.00']);
      expect((await assetRegisterAsOf(tx, AS_OF)).accumDrift.filter((r) => r.assetId === a.id)).toEqual([]);
      expect(await actionsOf(tx, a)).toEqual(['posted-without-journal']);
    });
  });

  it('salvage equal to the cost: the entries of 0 go and the year-end check no longer counts them', async () => {
    await inWorld(async (tx, w) => {
      const a = await oldAsset(tx, w, { acquired: `${Y}-01-10`, cost: 5 * JT, salvage: 5 * JT, months: 3 });
      const check = closeChecks().find((c) => c.id === 'depreciation-unposted')!;
      const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fy.id } });
      const unposted = async () => (await check.run(tx, closeCheckYear(fy))).count;
      expect(await unposted()).toBe(3);
      await applyDepreciationScheduleRepair(tx, await planOf(tx, a), APPROVER);
      expect(await scheduleOf(tx, a.id)).toEqual([]);
      expect(await unposted()).toBe(0);
      await assertBooks(tx, w);
    });
  });

  it('a closed year and a disposed asset are only reported; the open year is repaired', async () => {
    await inWorld(async (tx, w) => {
      const a = await oldAsset(tx, w, { acquired: `${Y}-10-31`, cost: 5 * JT, months: 5 });
      const gone = await oldAsset(tx, w, { acquired: `${Y}-01-31`, cost: 2 * JT, months: 2 });
      await tx.fixedAsset.update({ where: { id: gone.id }, data: { status: 'Disposed', disposalDate: new Date(`${Y}-06-01`) } });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      const plan = await planOf(tx, a, gone);
      expect(plan.filter((r) => r.assetId === a.id).map((r) => [r.action, r.seq, r.from, r.to])).toEqual([
        ['closed-year', 1, `${Y}-12-01`, `${Y}-11-01`],
        ['closed-year', 2, `${Y}-12-01`, `${Y}-12-01`],
        ['shift-month', 4, `${Y + 1}-03-01`, `${Y + 1}-02-01`],
        ['double-month', null, `${Y}-12-01`, null],
      ]);
      expect(plan.filter((r) => r.assetId === gone.id).map((r) => r.action)).toEqual(['disposed-asset']);
      const before = await scheduleOf(tx, gone.id);
      expect((await applyDepreciationScheduleRepair(tx, plan, APPROVER)).applied).toEqual([a.id]);
      expect(await scheduleOf(tx, a.id)).toEqual(
        [`${Y}-12`, `${Y}-12`, `${Y + 1}-01`, `${Y + 1}-02`, `${Y + 1}-03`].map((m) => `${m} 1000000.00`),
      );
      expect(await scheduleOf(tx, gone.id)).toEqual(before);
    });
  });

  it('an entry of an open year is not moved to a month before the first fiscal year', async () => {
    await inWorld(async (tx, w) => {
      const a = await oldAsset(tx, w, { acquired: `${Y}-05-31`, cost: 3 * JT, months: 3 });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { startDate: new Date(`${Y}-07-01`) } });
      expect((await planOf(tx, a)).map((r) => [r.action, r.seq, r.from, r.to])).toEqual([
        ['missing-year', 1, `${Y}-07-01`, `${Y}-06-01`],
        ['double-month', null, `${Y}-07-01`, null],
      ]);
    });
  });

  it('an asset posted between the plan and the apply is skipped, the others are changed', async () => {
    await inWorld(async (tx, w) => {
      const posted = await oldAsset(tx, w, { acquired: `${Y}-01-31`, cost: 4 * JT, months: 4 });
      const plan = await planOf(tx, posted);
      await postMonth(w, `${Y}-03`);
      const other = await oldAsset(tx, w, { acquired: `${Y}-01-31`, cost: 2 * JT, months: 2 });
      const before = await scheduleOf(tx, posted.id);
      const result = await applyDepreciationScheduleRepair(tx, [...plan, ...(await planOf(tx, other))], APPROVER);
      expect(result).toEqual({ approvedBy: APPROVER, applied: [other.id], skipped: [posted.assetNumber] });
      expect(await scheduleOf(tx, posted.id)).toEqual(before);
      expect(await auditsOf(tx, posted)).toEqual([]);
      await assertBooks(tx, w);
    });
  });
});
