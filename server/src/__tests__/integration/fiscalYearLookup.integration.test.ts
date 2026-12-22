/**
 * Integration test: fiscal-year lookup by WIB business day (E2-R2).
 *
 * getOpenFiscalYear puts 31 Dec 23:30 WIB in the old year and 1 Jan 03:00 WIB in the new one,
 * and bulk depreciation for December and January both find their fiscal year (December used
 * to fail because the year "ended" at 31 Dec 07:00 WIB), while a month split by a fiscal-year
 * boundary is still refused. Fiscal years are stored the way the
 * API stores them (`new Date('YYYY-MM-DD')`, UTC midnight). Everything runs in a rollback
 * transaction in a far future year.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { getOpenFiscalYear } from '../../utils/fiscalYear';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;
let userId: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  const user = await prisma.user.findFirst({ where: { role: 'Admin', isActive: true } });
  if (!user) throw new Error('No admin user.');
  userId = user.id;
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
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const OLD = 2096;
const NEW = 2097;

// Depreciation is not posted before its month: only the Date clock moves, past the fixture year.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${NEW + 1}-01-05T03:00:00Z`));
});
afterEach(() => { vi.useRealTimers(); });

async function twoYears(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 8);
  const mk = (y: number) =>
    tx.fiscalYear.create({ data: { name: `IT-FY-${y}-${tag}`, startDate: new Date(`${y}-01-01`), endDate: new Date(`${y}-12-31`) } });
  return { oldFy: await mk(OLD), newFy: await mk(NEW) };
}

async function makeAsset(tx: Tx, fiscalYearId: string, periodDays: string[]) {
  const [assetAcc, expenseAcc, accumAcc] = await Promise.all([
    tx.account.findFirst({ where: { rootType: 'ASSET', isGroup: false, isActive: true } }),
    tx.account.findFirst({ where: { rootType: 'EXPENSE', isGroup: false, isActive: true } }),
    tx.account.findFirst({ where: { rootType: 'ASSET', isGroup: false, isActive: true }, skip: 1 }),
  ]);
  if (!assetAcc || !expenseAcc || !accumAcc) throw new Error('Need asset and expense detail accounts.');
  const tag = Math.random().toString(36).slice(2, 8);
  return tx.fixedAsset.create({
    data: {
      assetNumber: `IT-FA-${tag}`,
      name: 'Mesin uji',
      category: 'Mesin',
      acquisitionDate: new Date(periodDays[0]),
      acquisitionCost: 1_200_000,
      usefulLifeMonths: 12,
      bookValue: 1_200_000,
      assetAccountId: assetAcc.id,
      depreciationAccountId: expenseAcc.id,
      accumulatedDepAccountId: accumAcc.id,
      fiscalYearId,
      createdBy: userId,
      // Schedule rows as the API writes them: the 1st of each month at UTC midnight.
      depreciationEntries: {
        create: periodDays.map((day, i) => ({ seq: i + 1, periodDate: new Date(`${day}T00:00:00.000Z`), amount: 100_000 })),
      },
    },
  });
}

d('fiscal year lookup by business day', () => {
  it('assigns year-end instants to the right year', async () => {
    await inRollback(async (tx) => {
      const { oldFy, newFy } = await twoYears(tx);
      const dec31 = await getOpenFiscalYear(tx, new Date(`${OLD}-12-31T16:30:00.000Z`)); // 23:30 WIB
      const jan1 = await getOpenFiscalYear(tx, new Date(`${OLD}-12-31T20:00:00.000Z`)); // 1 Jan 03:00 WIB
      expect(dec31.id).toBe(oldFy.id);
      expect(jan1.id).toBe(newFy.id);
    });
  });

  it('posts bulk depreciation for December and January', async () => {
    await inRollback(async (tx) => {
      const { oldFy, newFy } = await twoYears(tx);
      const asset = await makeAsset(tx, oldFy.id, [`${OLD}-12-01`, `${NEW}-01-01`]);

      for (const [month, fy] of [[`${OLD}-12`, oldFy], [`${NEW}-01`, newFy]] as const) {
        const r = await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { body: { month }, userId });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.posted).toBe(1);
        const entry = await tx.depreciationEntry.findFirst({
          where: { fixedAssetId: asset.id, isPosted: true, journalEntry: { fiscalYearId: fy.id } },
        });
        expect(entry, month).not.toBeNull();
      }
    });
  });

  it('books bulk depreciation of a month split by a fiscal-year boundary to the year holding the 1st', async () => {
    await inRollback(async (tx) => {
      const tag = Math.random().toString(36).slice(2, 8);
      const mk = (name: string, start: string, end: string) =>
        tx.fiscalYear.create({ data: { name: `IT-FY-${name}-${tag}`, startDate: new Date(start), endDate: new Date(end) } });
      const fyA = await mk('A', `${OLD}-03-15`, `${NEW}-03-14`);
      await mk('B', `${NEW}-03-15`, `${NEW + 1}-03-14`);
      const asset = await makeAsset(tx, fyA.id, [`${NEW}-03-01`]);

      const r = await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { body: { month: `${NEW}-03` }, userId });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const posted = await tx.depreciationEntry.findMany({ where: { fixedAssetId: asset.id, isPosted: true }, include: { journalEntry: true } });
      expect(posted.map((e) => [e.journalEntry!.date.toISOString().slice(0, 10), e.journalEntry!.fiscalYearId])).toEqual([[`${NEW}-03-01`, fyA.id]]);
    });
  });
});
