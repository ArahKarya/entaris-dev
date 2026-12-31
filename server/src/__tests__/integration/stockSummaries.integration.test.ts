/**
 * Integration test: stock count, movement and warehouse dashboard summaries (E3-R14, PR-9.H2), on
 * fixtures made here inside a rollback transaction (helpers/salesFlowFixture.ts world, stock from
 * helpers/inventoryFixture.ts seedStock, the count and the transfer through the real route and
 * service). The PRD acceptances:
 * - surplus 1 jt and deficit 3 jt: net −2 jt, equal to what the count's journal put on the
 *   inventory account (difference 0); the gross legacy total stays 4 jt;
 * - a transfer of 5 jt is not in the in/out totals of the movement summary;
 * - an inactive item still holding stock is in the warehouse dashboard value.
 * Plus: a count's own Revaluation row (a legacy count revaluation) is in the net and, with no
 * journal line behind it, shows as the difference; a cancelled count keeps its split and has no
 * journal check; a count from before the value ledger takes its revaluation from its journal's
 * 'Revaluasi nilai' lines; the journal check holds when INVENTORY_VARIANCE sits on an ASSET account
 * (an old mapping). Dashboard figures are read as before/after deltas (the database holds other
 * items). Every scenario ends with assertLedgerInvariant. Fiscal year 2420.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { ensureAdminRole } from '../helpers/adminRole';
import { COUNT_REASON } from '../helpers/shrinkageFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { submitStockTransferInTx } from '../../services/stockTransfer';
import { averageAfter } from '../../services/inventory/inventoryValueMath';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
// "Today" (the day of a cancel's true-up journal) is a day of the fixture year.
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import stockOpnameRouter from '../../routes/stockOpname';
import movementsRouter from '../../routes/inventory/movements';
import dashboardRouter from '../../routes/inventory/dashboard';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2420;
const day = (md: string) => `${YEAR}-${md}`;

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

interface World extends SalesFlowWorld {
  /** A second item on the same inventory account. */
  bran: { id: string };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = day('09-15');
      try {
        await ensureAdminRole(tx);
        const base = await createSalesFlowWorld(tx, YEAR);
        // Leaf mapped to INVENTORY_VARIANCE inside the transaction (a database may share it with rounding).
        const variance = await tx.account.create({
          data: { name: 'IT-SS Selisih Persediaan', accountNumber: `IT-SS-VAR-${Date.now().toString(36)}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
        });
        await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_VARIANCE' } });
        await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_VARIANCE', accountId: variance.id } });
        await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_LOSS' } });
        await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_LOSS', accountId: variance.id } });
        systemAccounts.invalidateCache();
        const bran = await tx.inventoryItem.create({
          data: { code: `SS-BKT-${Date.now().toString(36)}`, name: 'Bekatul SS', unit: 'kg', isActive: true, accountId: base.accounts.inventory.id },
        });
        const w = { ...base, bran: { id: bran.id } };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id, w.bran.id], { warehouses: true });
      } finally {
        state.tx = null;
        state.today = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Surplus 100 kg of an item at 10.000 (1 jt) and deficit 250 kg of another at 12.000 (3 jt). */
async function postSurplusAndDeficit(tx: Tx, w: World) {
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1000, avg: 10_000, date: day('02-01'), userId: w.userId });
  await seedStock(tx, { itemId: w.bran.id, warehouseId: w.warehouseA.id, qty: 1000, avg: 12_000, date: day('02-01'), userId: w.userId });
  const res = await callRoute(stockOpnameRouter, 'post', '/', {
    userId: w.userId,
    body: {
      date: day('03-31'),
      warehouseId: w.warehouseA.id,
      items: [
        { itemId: w.item.id, actualStock: 1100, expectedSystemStock: 1000, reason: COUNT_REASON },
        { itemId: w.bran.id, actualStock: 750, expectedSystemStock: 1000, reason: COUNT_REASON },
      ],
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; opnameNumber: string };
}

const detail = async (id: string) => {
  const res = await callRoute(stockOpnameRouter, 'get', '/:id', { params: { id } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};

const listRow = async (id: string, number: string) => {
  const res = await callRoute(stockOpnameRouter, 'get', '/', { query: { page: '1', search: number } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data as { id: string }[]).find((r) => r.id === id);
};

d('stock summaries (E3-R14, PR-9.H2)', () => {
  it('a count with surplus 1 jt and deficit 3 jt: net −2 jt, equal to its journal; gross 4 jt stays', async () => {
    await inWorld(async (tx, w) => {
      const so = await postSurplusAndDeficit(tx, w);

      const { summary } = await detail(so.id);
      expect(summary).toEqual({
        totalVariance: 4_000_000, itemsWithDiff: 2, surplusValue: 1_000_000, deficitValue: 3_000_000,
        revaluationValue: 0, netValue: -2_000_000, journalNet: -2_000_000, difference: 0,
      });

      expect(await listRow(so.id, so.opnameNumber)).toMatchObject({
        totalVariance: 4_000_000, itemsWithDiff: 2, surplusValue: 1_000_000, deficitValue: 3_000_000, revaluationValue: 0, netValue: -2_000_000,
      });
    });
  });

  it('a count revaluation with no journal line is in the net and shows as the difference to the journal', async () => {
    await inWorld(async (tx, w) => {
      const so = await postSurplusAndDeficit(tx, w);
      // A count revaluation written before PR-6.8a: a Revaluation row of the count, no journal line.
      const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
      const stockValue = new Decimal(item.stockValue.toString()).plus(250_000);
      await tx.inventoryItem.update({
        where: { id: w.item.id },
        data: { stockValue: stockValue.toString(), averageCost: averageAfter(new Decimal(item.currentStock.toString()), stockValue, item.averageCost.toString()).toString() },
      });
      await tx.stockMovement.create({
        data: {
          movementNumber: `IT-SS-REV-${Date.now().toString(36)}`, date: new Date(`${day('03-31')}T00:00:00.000Z`), itemId: w.item.id,
          movementType: 'Revaluation', quantity: 0, unitCost: 0, totalValue: 250_000, valueDelta: 250_000,
          referenceType: 'StockOpname', referenceId: so.id, referenceNumber: so.opnameNumber, fiscalYearId: w.fyId, createdById: w.userId,
        },
      });

      const { summary } = await detail(so.id);
      expect(summary).toMatchObject({ revaluationValue: 250_000, netValue: -1_750_000, journalNet: -2_000_000, difference: 250_000 });
    });
  });

  it('a count from before the value ledger takes its revaluation from its journal lines (no Revaluation row)', async () => {
    await inWorld(async (tx, w) => {
      const so = await postSurplusAndDeficit(tx, w);
      // Legacy shape: the count revalued the item through averageCost directly and journalled only a
      // 'Revaluasi nilai' pair in its JV family; the value-ledger backfill wrote no Revaluation row for it.
      const variance = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'INVENTORY_VARIANCE' } });
      const desc = `Revaluasi nilai Gabah (10000 -> 10250): ${so.opnameNumber}`;
      await postJournal(tx, {
        date: new Date(`${day('03-31')}T00:00:00.000Z`), narration: 'IT-SS legacy revaluation', sourceType: 'SYSTEM_DOC', createdBy: w.userId,
        entryNumber: `JV-${so.opnameNumber}-LGC`, accountRule: DOCUMENT_RULE, partyRule: 'off',
        lines: [
          { accountId: w.accounts.inventory.id, debit: '250000', credit: 0, description: desc },
          { accountId: variance.accountId, debit: 0, credit: '250000', description: desc },
        ],
      });

      const { summary } = await detail(so.id);
      expect(summary).toMatchObject({ revaluationValue: 250_000, netValue: -1_750_000, journalNet: -1_750_000, difference: 0 });
      expect(await listRow(so.id, so.opnameNumber)).toMatchObject({ revaluationValue: 250_000, netValue: -1_750_000 });
    });
  });

  it('the journal check holds when INVENTORY_VARIANCE is mapped to an ASSET account', async () => {
    await inWorld(async (tx, w) => {
      // An old mapping (the mapping screen now refuses a non-EXPENSE account for the role).
      const suspense = await tx.account.create({
        data: { name: 'IT-SS Selisih Persediaan (suspense)', accountNumber: `IT-SS-SUS-${Date.now().toString(36)}`, accountType: 'ASSET', rootType: 'ASSET' },
      });
      await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_VARIANCE' } });
      await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_VARIANCE', accountId: suspense.id } });
      systemAccounts.invalidateCache();
      const so = await postSurplusAndDeficit(tx, w);

      const { summary } = await detail(so.id);
      expect(summary).toMatchObject({ netValue: -2_000_000, journalNet: -2_000_000, difference: 0 });
    });
  });

  it('a cancelled count keeps its split and has no journal check', async () => {
    await inWorld(async (tx, w) => {
      const so = await postSurplusAndDeficit(tx, w);
      const { userId, role } = await createCapUser(tx, ['doc.cancel']);
      const cancel = await callRoute(stockOpnameRouter, 'put', '/:id/cancel', { params: { id: so.id }, userId, role });
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);

      const { summary } = await detail(so.id);
      expect(summary).toMatchObject({ surplusValue: 1_000_000, deficitValue: 3_000_000, netValue: -2_000_000, journalNet: null, difference: null });
    });
  });

  it('a transfer of 5 jt is not in the in/out totals of the movement summary', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1000, avg: 10_000, date: day('04-01'), userId: w.userId });
      await submitStockTransferInTx(tx, {
        date: day('04-02'), fromWarehouseId: w.warehouseA.id, toWarehouseId: w.warehouseB.id, items: [{ itemId: w.item.id, quantity: 500 }],
      }, w.userId);

      const res = await callRoute(movementsRouter, 'get', '/summary', {
        query: { itemId: w.item.id, startDate: day('04-01'), endDate: day('04-30') },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({
        count: 3, cancelledCount: 0,
        inCount: 1, inQty: 1000, inValue: 10_000_000,
        outCount: 0, outQty: 0, outValue: 0,
        transferInCount: 1, transferInQty: 500, transferInValue: 5_000_000,
        transferOutCount: 1, transferOutQty: 500, transferOutValue: 5_000_000,
        revaluationCount: 0, revaluationValue: 0,
      });
    });
  });

  it('an inactive item still holding stock is in the warehouse dashboard value; one without stock is not', async () => {
    await inWorld(async (tx, w) => {
      const metrics = async () => (await callRoute(dashboardRouter, 'get', '/metrics')).body;
      const categoryTotal = async () => (await callRoute(dashboardRouter, 'get', '/stock-value', { query: { groupBy: 'category' } })).body.total as number;
      const warehouseTotal = async () => (await callRoute(dashboardRouter, 'get', '/stock-value', { query: { groupBy: 'warehouse' } })).body.total as number;
      const before = { metrics: await metrics(), category: await categoryTotal(), warehouse: await warehouseTotal() };

      // 10 kg at 1.000 = 10.000 on an item that is then deactivated; the second item stays empty.
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 10, avg: 1_000, date: day('05-01'), userId: w.userId });
      await tx.inventoryItem.updateMany({ where: { id: { in: [w.item.id, w.bran.id] } }, data: { isActive: false } });

      const after = await metrics();
      expect(new Decimal(after.inventoryValue).minus(before.metrics.inventoryValue).toFixed(2)).toBe('10000.00');
      expect(after.inactiveWithStock - before.metrics.inactiveWithStock).toBe(1);
      expect(new Decimal(await categoryTotal()).minus(before.category).toFixed(2)).toBe('10000.00');
      expect(new Decimal(await warehouseTotal()).minus(before.warehouse).toFixed(2)).toBe('10000.00');

      const top = (await callRoute(dashboardRouter, 'get', '/top-items')).body as { id: string; isActive: boolean; stockValue: number }[];
      expect(top.find((i) => i.id === w.item.id)).toMatchObject({ isActive: false, stockValue: 10_000 });
      expect(top.some((i) => i.id === w.bran.id)).toBe(false);
    });
  });
});
