/**
 * Integration test: the report screens of UI/UX package 2-5.
 * 47: GET /api/coa shows an account without a parent under the group of its number, parentId unchanged.
 * 50: GET /api/dashboard/fixed-assets names the unposted months before this one.
 * Every fixture lives in a rollback transaction.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import coaRouter from '../../routes/coa';
import dashboardFixedAssets from '../../routes/dashboard/fixedAssets';
import { businessToday } from '../../utils/businessDate';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

const ROLLBACK = new Error('rollback');
async function inTx(fn: (tx: Tx) => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    state.tx = tx;
    try {
      await fn(tx);
    } finally {
      state.tx = null;
    }
    throw ROLLBACK;
  }, { timeout: 60000 }).catch((e) => { if (e !== ROLLBACK) throw e; });
}

const account = (accountNumber: string, isGroup: boolean, parentId: string | null = null) => ({
  accountNumber, name: `IT ${accountNumber}`, accountType: 'EXPENSE' as never, rootType: 'EXPENSE' as const, isGroup, parentId,
});

d('report screens (step 14 stage 2)', () => {
  it('47: the chart shows a loose account under its group and leaves its parentId empty', () => inTx(async (tx) => {
    const group = await tx.account.create({ data: account('2461', true) });
    const loose = await tx.account.create({ data: account('2461.7', false) });
    const res = await callRoute(coaRouter, 'get', '/');
    const rows = res.body as Array<{ id: string; children: Array<{ id: string; parentId: string | null }> }>;
    expect(rows.find((r) => r.id === loose.id)).toBeUndefined();
    expect(rows.find((r) => r.id === group.id)?.children).toMatchObject([{ id: loose.id, parentId: null }]);
  }));

  it('100: rule=manual_journal lists the accounts a manual journal accepts from the caller', () => inTx(async (tx) => {
    const receivable = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'AR' }, select: { accountId: true } });
    const plain = await tx.account.create({ data: account('2461.9', false) });
    const ids = async (caps: Parameters<typeof createCapUser>[1]) => {
      const user = await createCapUser(tx, caps);
      const res = await callRoute(coaRouter, 'get', '/flat', { query: { rule: 'manual_journal' }, userId: user.userId, role: user.role });
      return (res.body as Array<{ id: string }>).map((a) => a.id);
    };
    expect(await ids([])).toContain(plain.id);
    expect(await ids([])).not.toContain(receivable.accountId);
    expect(await ids(['journal.control'])).toContain(receivable.accountId);
  }));

  it('50: an unposted month before this one is overdue, this month and later are upcoming', () => inTx(async (tx) => {
    const read = async () => (await callRoute(dashboardFixedAssets, 'get', '/')).body as {
      depreciationDue: { thisMonthAmount: number; upcoming: Array<{ assetNumber: string }>; overdue: { count: number; amount: number; entries: Array<{ assetNumber: string }> } };
    };
    const before = (await read()).depreciationDue;
    const acc = await tx.account.create({ data: account('2461.8', false) });
    const owner = await createCapUser(tx, []);
    const year = await tx.fiscalYear.findFirstOrThrow({ select: { id: true } });
    const [y, m] = businessToday().split('-').map(Number);
    const month = (offset: number) => new Date(Date.UTC(y, m - 1 + offset, 1));
    await tx.fixedAsset.create({
      data: {
        assetNumber: 'IT-FA-2461', name: 'IT', category: 'IT', acquisitionDate: month(-2), acquisitionCost: new Prisma.Decimal(300), usefulLifeMonths: 3,
        bookValue: new Prisma.Decimal(300), assetAccountId: acc.id, depreciationAccountId: acc.id, accumulatedDepAccountId: acc.id, createdBy: owner.userId, fiscalYearId: year.id,
        depreciationEntries: { create: [-1, 0, 1].map((o, i) => ({ periodDate: month(o), amount: new Prisma.Decimal(100), seq: i + 1 })) },
      } as never,
    });
    const after = (await read()).depreciationDue;
    expect(after.thisMonthAmount - before.thisMonthAmount).toBe(100);
    expect([after.overdue.count - before.overdue.count, after.overdue.amount - before.overdue.amount]).toEqual([1, 100]);
    expect(after.overdue.entries.map((e) => e.assetNumber)).toContain('IT-FA-2461');
  }));
});
