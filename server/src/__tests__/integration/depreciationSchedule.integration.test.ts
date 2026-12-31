/**
 * E8-R2 (PR-10.A2): the monthly depreciation schedule of a new asset, through the real routes.
 * - Acquired on 31 January at 1.2 million a month: one row per month from February, none skipped or
 *   doubled; the bulk run of March posts 1.2 million and the register moves by the same amount.
 * - 1 million over 3 months adds up to 1,000,000.00; salvage = cost has no schedule; salvage > cost is
 *   refused, also for one row of an import, which then creates nothing; a failing schedule leaves no asset.
 * - Migration *_depreciation_seq numbers existing rows, two rows of the same month included, and
 *   un-posting follows that number.
 * Fixture year 2435, everything in a rollback transaction.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, createReportWorld, mapCashAccount, type ReportWorld } from '../helpers/reportFixture';
import { createAssetAccounts, depreciateFromNextMonth } from '../helpers/registerFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { SALVAGE_EXCEEDS_COST } from '../../services/assets/fixedAssetCreate';
import { DEPRECIATION_NOT_LAST } from '../../services/fixedAssetDepreciationCancel';
import { systemAccounts } from '../../services/systemAccounts';
import fixedAssetsRouter from '../../routes/fixedAssets';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2435;
const JT = 1_000_000;

// Depreciation is not posted before its month: only the Date clock moves, past the fixture year.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${Y + 1}-01-05T03:00:00Z`));
});
afterEach(() => { vi.useRealTimers(); });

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

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends ReportWorld {
  actor: { userId: string; role: string };
  assetAccountId: string;
  accumAccountId: string;
  expenseAccountId: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      try {
        const base = await createReportWorld(tx, Y);
        await mapCashAccount(tx, base.accounts.cash.id);
        const { asset, accum, expense } = await createAssetAccounts(tx);
        await fn(tx, {
          ...base,
          actor: await createCapUser(tx, [], { superAdmin: true }),
          assetAccountId: asset.id,
          accumAccountId: accum.id,
          expenseAccountId: expense.id,
        });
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

const assetBody = (w: World, over: Record<string, unknown> = {}) => ({
  name: 'IT-A2 Mesin',
  category: `IT-A2-${w.fy.id}`,
  acquisitionDate: `${Y}-01-31`,
  acquisitionCost: 12 * 1.2 * JT,
  usefulLifeMonths: 12,
  salvageValue: 0,
  assetAccountId: w.assetAccountId,
  depreciationAccountId: w.expenseAccountId,
  accumulatedDepAccountId: w.accumAccountId,
  acquisitionSource: 'NEW_JOURNAL',
  counterAccountId: w.accounts.cash.id,
  ...over,
});

const call = (w: World, path: string, body: unknown, params?: Record<string, string>): Promise<RouteResult> =>
  callRoute(fixedAssetsRouter, 'post', path, { body, params, ...w.actor });

async function create(w: World, over: Record<string, unknown> = {}): Promise<string> {
  const r = await call(w, '/', assetBody(w, over));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}

/** The schedule as GET /:id returns it. */
async function scheduleOf(id: string): Promise<Array<{ id: string; seq: number; day: string; amount: string }>> {
  const r = await callRoute(fixedAssetsRouter, 'get', '/:id', { params: { id } });
  expect(r.status).toBe(200);
  return r.body.depreciationEntries.map((e: { id: string; seq: number; periodDate: Date; amount: { toFixed(n: number): string } }) => ({
    id: e.id, seq: e.seq, day: e.periodDate.toISOString(), amount: e.amount.toFixed(2),
  }));
}

const monthStart = (i: number) => new Date(Date.UTC(Y, i, 1)).toISOString();
const assetsOf = (tx: Tx, w: World) => tx.fixedAsset.count({ where: { category: `IT-A2-${w.fy.id}` } });

d('depreciation schedule of a new asset (E8-R2)', () => {
  it('31 January, 1.2 million a month: one row per month from February; the March run moves GL and register alike', async () => {
    await inWorld(async (tx, w) => {
      const id = await create(w);
      const rows = await scheduleOf(id);
      expect(rows.map(({ seq, day, amount }) => ({ seq, day, amount }))).toEqual(
        Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, day: monthStart(i + 1), amount: '1200000.00' })),
      );

      for (const [i, month] of ['02', '03'].entries()) {
        const run = await call(w, '/depreciate-bulk', { month: `${Y}-${month}` });
        expect(run.status, JSON.stringify(run.body)).toBe(200);
        expect(run.body).toMatchObject({ posted: 1, totalAmount: 1.2 * JT });
        const total = (i + 1) * 1.2 * JT;
        const asset = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
        expect(asset.accumulatedDepreciation.toFixed(2)).toBe(total.toFixed(2));
        expect(asset.bookValue.toFixed(2)).toBe((14.4 * JT - total).toFixed(2));
        const gl = await tx.accountingLedgerEntry.aggregate({
          where: { accountId: w.accumAccountId, isCancelled: false }, _sum: { debit: true, credit: true },
        });
        expect(Number(gl._sum.credit) - Number(gl._sum.debit)).toBe(total);
      }
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  });

  it('1 million over 3 months: the rows add up to 1,000,000.00', async () => {
    await inWorld(async (_tx, w) => {
      const rows = await scheduleOf(await create(w, { acquisitionCost: JT, usefulLifeMonths: 3 }));
      expect(rows.map((r) => r.amount)).toEqual(['333333.33', '333333.33', '333333.34']);
    });
  });

  it('salvage equal to the cost: an asset without a schedule; above the cost: 400 and no asset', async () => {
    await inWorld(async (tx, w) => {
      expect(await scheduleOf(await create(w, { acquisitionCost: 5 * JT, salvageValue: 5 * JT }))).toEqual([]);
      const r = await call(w, '/', assetBody(w, { acquisitionCost: 5 * JT, salvageValue: 5 * JT + 0.01 }));
      expect(r.status).toBe(400);
      expect(r.body.code).toBe(SALVAGE_EXCEEDS_COST);
      const badDate = await call(w, '/', assetBody(w, { acquisitionDate: `${Y}-02-31` }));
      expect(badDate).toMatchObject({ status: 400, body: { error: 'Tanggal akuisisi tidak valid.' } });
      expect(await assetsOf(tx, w)).toBe(1);
    });
  });

  it('a failing schedule leaves no asset behind', async () => {
    await inWorld(async (tx, w) => {
      await tx.$executeRawUnsafe(`ALTER TABLE depreciation_entries ADD CONSTRAINT it_a2_fail CHECK (fixed_asset_id = '') NOT VALID`);
      const r = await call(w, '/', assetBody(w));
      expect(r.status).toBe(500);
      expect(await assetsOf(tx, w)).toBe(0);
    });
  });

  it('import: same schedule; one row with salvage above the cost or a bad date names the asset and imports nothing', async () => {
    await inWorld(async (tx, w) => {
      const good = assetBody(w, { name: 'IT-A2 Impor' });
      const file = (...assets: unknown[]) => ({ acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, assets });
      const bad = await call(w, '/import', file(good, assetBody(w, { name: 'IT-A2 Salah', salvageValue: 99 * JT })));
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({
        error: 'Aset ke-2 (IT-A2 Salah): Nilai sisa tidak boleh melebihi harga perolehan.', code: SALVAGE_EXCEEDS_COST,
      });
      for (const acquisitionDate of [`05/03/${Y}`, `${Y}-2-30`, `${Y}-02-31T00:00:00.000Z`, '0206-01-15', '20260-01-15']) {
        const badDate = await call(w, '/import', file(good, assetBody(w, { name: 'IT-A2 Salah', acquisitionDate })));
        expect(badDate, acquisitionDate).toMatchObject({
          status: 400, body: { error: 'Aset ke-2 (IT-A2 Salah): Tanggal akuisisi tidak valid.' },
        });
      }
      expect(await assetsOf(tx, w)).toBe(0);

      const ok = await call(w, '/import', file(good, assetBody(w, { name: 'IT-A2 Tanpa susut', salvageValue: 12 * 1.2 * JT })));
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body).toMatchObject({ success: true, count: 2, scheduleEntries: 12 });
      const { id } = await tx.fixedAsset.findFirstOrThrow({ where: { name: 'IT-A2 Impor', category: good.category } });
      expect((await scheduleOf(id)).map((r) => r.day)).toEqual(Array.from({ length: 12 }, (_, i) => monthStart(i + 1)));
    });
  });
});

/** The statements of migration *_depreciation_seq (no semicolon inside a statement). */
function migrationStatements(): string[] {
  const dir = join(__dirname, '../../../prisma/migrations');
  const folder = readdirSync(dir).find((n) => n.endsWith('_depreciation_seq'));
  if (!folder) throw new Error('migration folder *_depreciation_seq not found');
  const sql = readFileSync(join(dir, folder, 'migration.sql'), 'utf8').replace(/^--.*$/gm, '');
  return sql.split(';').map((s) => s.trim()).filter(Boolean);
}

d('depreciation_entries.seq (migration and un-posting)', () => {
  it('numbers old rows by period_date, created_at, id; two rows of one month are un-posted in that order', async () => {
    await inWorld(async (tx, w) => {
      const id = await create(w, { usefulLifeMonths: 4, acquisitionCost: 4 * JT });
      const other = await create(w, { usefulLifeMonths: 2, acquisitionCost: 2 * JT });
      // The old schedule of an asset acquired on 31 January: Mar, Mar, May, May (last row created first).
      await tx.depreciationEntry.deleteMany({ where: { fixedAssetId: id } });
      const uuid = (letter: string) => letter.repeat(8) + w.fy.id.slice(8);
      const old = [
        { id: uuid('d'), month: '05', createdAt: '01' },
        { id: uuid('c'), month: '05', createdAt: '01' },
        { id: uuid('a'), month: '03', createdAt: '02' },
        { id: uuid('b'), month: '03', createdAt: '01' },
      ];
      await tx.depreciationEntry.createMany({
        data: old.map((e, i) => ({
          id: e.id, fixedAssetId: id, seq: i + 1, amount: JT,
          periodDate: new Date(`${Y}-${e.month}-01`), createdAt: new Date(`${Y}-02-${e.createdAt}`),
        })),
      });

      await tx.$executeRawUnsafe('ALTER TABLE depreciation_entries DROP COLUMN seq');
      for (const statement of migrationStatements()) await tx.$executeRawUnsafe(statement);

      const rows = await scheduleOf(id);
      expect(rows.map((r) => [r.seq, r.id[0], r.day.slice(5, 7)])).toEqual([
        [1, 'b', '03'], [2, 'a', '03'], [3, 'c', '05'], [4, 'd', '05'],
      ]);
      expect((await scheduleOf(other)).map((r) => [r.seq, r.day])).toEqual([[1, monthStart(1)], [2, monthStart(2)]]);

      for (const row of rows.slice(0, 2)) {
        const r = await call(w, '/:id/depreciate', { entryId: row.id }, { id });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      const cancel = (entryId: string) => call(w, '/:id/depreciation/:entryId/cancel', {}, { id, entryId });
      expect(await cancel(rows[0].id)).toMatchObject({ status: 400, body: { code: DEPRECIATION_NOT_LAST } });
      expect((await cancel(rows[1].id)).status).toBe(200);
      expect((await cancel(rows[0].id)).status).toBe(200);
      const asset = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
      expect(asset.accumulatedDepreciation.toFixed(2)).toBe('0.00');
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });

      await expect(tx.depreciationEntry.create({
        data: { fixedAssetId: id, seq: 1, periodDate: new Date(`${Y}-06-01`), amount: JT },
      })).rejects.toMatchObject({ code: 'P2002' });
    });
  });
});
