/**
 * Integration test: stock and value as of a date from the value ledger, and the valued stock card
 * (E3-R15, PR-6.13c), on fixtures made here inside a rollback transaction (goods in through the
 * real STT service, transfers through the real transfer service, a valuation baseline through
 * postRevaluation the way the value-ledger migration writes one). The plan's acceptances, with the
 * year end of the PRD example moved to a month end (one fixture year):
 * - 100.000 kg at 10.000 held on 30 Jun shows 1.000.000.000 as of 30 Jun although the average is
 *   12.000 now (a 1 Jul receipt at 14.000): the old snapshot valued it at today's average;
 * - a day before the item's baseline: the quantity, no value (VALUATION_BEFORE_BASELINE);
 * - quantity parity of the snapshot with the PR-6.8a walk (qtyAsOfByWarehouse).
 * Plus: a transfer moves value between warehouses by quantity share, an inactive warehouse that
 * holds stock is listed, the stock card agrees with the snapshot on both ends, item and warehouse,
 * and value no warehouse holds is its own figure of the snapshot and the daily report and part of
 * their grand total. Every scenario ends with assertLedgerInvariant (warehouses included). Fiscal
 * year 2127.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { submitStockTransferInTx } from '../../services/stockTransfer';
import { postRevaluation } from '../../services/inventory/inventoryLedger';
import { qtyAsOfByWarehouse, VALUATION_BEFORE_BASELINE } from '../../services/inventory/stockAsOf';
import { startOfBusinessDay } from '../../utils/businessDate';
import { systemAccounts } from '../../services/systemAccounts';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import warehousesRouter from '../../routes/warehouses';
import itemsRouter from '../../routes/inventory/items';
import operationalRouter from '../../routes/reports/operational';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2127;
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
  /** A second item on the same inventory account, valued from a baseline on 1 Mar. */
  bran: { id: string };
  /** A user holding the inventory view right, for the stock card route (requirePerm). */
  viewer: { userId: string; role: string };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createSalesFlowWorld(tx, YEAR);
        const bran = await tx.inventoryItem.create({
          data: { code: `SA-BKT-${Date.now().toString(36)}`, name: 'Bekatul SA', unit: 'kg', isActive: true, accountId: base.accounts.inventory.id },
        });
        const viewer = await createCapUser(tx, [], { perms: { inventory: 'view' } });
        const w = { ...base, bran: { id: bran.id }, viewer };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id, w.bran.id], { warehouses: true });
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** 100.000 kg at 10.000 on 10 Jun into A, 40.000 kg to B on 15 Jun, 100.000 kg at 14.000 on 1 Jul into A. */
async function gkpHistory(tx: Tx, w: World) {
  await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100_000, avg: 10_000, day: day('06-10') });
  await submitStockTransferInTx(tx, {
    date: day('06-15'), fromWarehouseId: w.warehouseA.id, toWarehouseId: w.warehouseB.id,
    items: [{ itemId: w.item.id, quantity: 40_000 }],
  }, w.userId);
  await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100_000, avg: 14_000, day: day('07-01') });
}

/** 1.000 kg at 5.000 on 10 Feb, then a ValuationBaseline of +1.000.000 dated 1 Mar (no journal, like the migration). */
async function branWithBaseline(tx: Tx, w: World) {
  await seedStock(tx, { itemId: w.bran.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 5_000, date: day('02-10'), fiscalYearId: w.fyId, userId: w.userId });
  await postRevaluation(tx, {
    itemId: w.bran.id, date: startOfBusinessDay(day('03-01')), fiscalYearId: w.fyId, createdById: w.userId,
    delta: 1_000_000, referenceType: 'ValuationBaseline', wholeToInventory: true,
    notes: 'Nilai awal buku nilai (fixture)',
  });
}

interface SnapLine { itemId: string; qty: number; averageCost: number | null; value: number | null; valueStatus?: string; valueAvailableFrom?: string }
interface SnapWarehouse { warehouseId: string; isActive: boolean; items: SnapLine[]; totalValue: number }

async function snapshot(on: string, warehouseIds?: string[]) {
  const res = await callRoute(warehousesRouter, 'get', '/stock-snapshot', {
    query: { date: on, ...(warehouseIds ? { warehouseIds: warehouseIds.join(',') } : {}) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const warehouses = res.body.warehouses as SnapWarehouse[];
  const line = (warehouseId: string, itemId: string) => warehouses.find((x) => x.warehouseId === warehouseId)?.items.find((i) => i.itemId === itemId);
  return { body: res.body, warehouses, line };
}

async function stockCard(w: World, itemId: string, query: Record<string, string>) {
  const res = await callRoute(itemsRouter, 'get', '/:id/stock-card', { params: { id: itemId }, query, userId: w.viewer.userId, role: w.viewer.role });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

d('stock and value as of a date from the value ledger (E3-R15, PR-6.13c)', () => {
  it('30 Jun keeps 100.000 kg x 10.000 = 1.000.000.000 although the average is 12.000 now', async () => {
    await inWorld(async (tx, w) => {
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100_000, avg: 10_000, day: day('06-10') });
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100_000, avg: 14_000, day: day('07-01') });
      const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
      expect(item.averageCost.toFixed(2)).toBe('12000.00');

      const june = await snapshot(day('06-30'), [w.warehouseA.id]);
      expect(june.line(w.warehouseA.id, w.item.id)).toMatchObject({ qty: 100_000, averageCost: 10_000, value: 1_000_000_000 });
      expect(june.body.grandTotalValue).toBe(1_000_000_000);

      const july = await snapshot(day('07-31'), [w.warehouseA.id]);
      expect(july.line(w.warehouseA.id, w.item.id)).toMatchObject({ qty: 200_000, averageCost: 12_000, value: 2_400_000_000 });
    });
  });

  it('a transfer moves value between warehouses by quantity share; the item value stays', async () => {
    await inWorld(async (tx, w) => {
      await gkpHistory(tx, w);
      const before = await snapshot(day('06-14'), [w.warehouseA.id, w.warehouseB.id]);
      expect(before.line(w.warehouseA.id, w.item.id)?.value).toBe(1_000_000_000);
      expect(before.line(w.warehouseB.id, w.item.id)).toBeUndefined();

      const june = await snapshot(day('06-30'), [w.warehouseA.id, w.warehouseB.id]);
      expect(june.line(w.warehouseA.id, w.item.id)).toMatchObject({ qty: 60_000, value: 600_000_000 });
      expect(june.line(w.warehouseB.id, w.item.id)).toMatchObject({ qty: 40_000, value: 400_000_000 });
      expect(june.body.grandTotalValue).toBe(1_000_000_000);
    });
  });

  it('a day before the item baseline shows the quantity without a value; from the baseline day on it is valued', async () => {
    await inWorld(async (tx, w) => {
      await branWithBaseline(tx, w);
      const feb = await snapshot(day('02-28'), [w.warehouseA.id]);
      expect(feb.line(w.warehouseA.id, w.bran.id)).toMatchObject({
        qty: 1_000, value: null, averageCost: null, valueStatus: VALUATION_BEFORE_BASELINE, valueAvailableFrom: day('03-01'),
      });
      expect(feb.body.grandTotalValue).toBe(0);
      expect(feb.body.valuationNote).toContain('sebelum nilai awal');

      const mar = await snapshot(day('03-01'), [w.warehouseA.id]);
      expect(mar.line(w.warehouseA.id, w.bran.id)).toMatchObject({ qty: 1_000, value: 6_000_000, averageCost: 6_000 });
      expect(mar.line(w.warehouseA.id, w.bran.id)?.valueStatus).toBeUndefined();
    });
  });

  it('quantity parity with the PR-6.8a walk on every day of the history', async () => {
    await inWorld(async (tx, w) => {
      await gkpHistory(tx, w);
      await branWithBaseline(tx, w);
      const ids = [w.warehouseA.id, w.warehouseB.id];
      for (const on of [day('02-09'), day('02-28'), day('06-10'), day('06-15'), day('06-30'), day('07-01')]) {
        const legacy = await qtyAsOfByWarehouse(tx, { warehouseIds: ids, itemIds: [w.item.id, w.bran.id], day: on });
        const snap = await snapshot(on, ids);
        for (const wh of ids) {
          for (const itemId of [w.item.id, w.bran.id]) {
            const expected = legacy.get(`${itemId}::${wh}`)?.toNumber() ?? 0;
            expect(snap.line(wh, itemId)?.qty ?? 0, `${on} ${wh} ${itemId}`).toBe(expected);
          }
        }
      }
    });
  });

  it('an inactive warehouse that holds stock on the date is listed without a filter', async () => {
    await inWorld(async (tx, w) => {
      await gkpHistory(tx, w);
      await tx.warehouse.update({ where: { id: w.warehouseB.id }, data: { isActive: false } });
      const june = await snapshot(day('06-30'));
      const b = june.warehouses.find((x) => x.warehouseId === w.warehouseB.id);
      expect(b?.isActive).toBe(false);
      expect(june.line(w.warehouseB.id, w.item.id)).toMatchObject({ qty: 40_000, value: 400_000_000 });
    });
  });

  it('the item stock card runs quantity and value from the opening to the snapshot closing', async () => {
    await inWorld(async (tx, w) => {
      await gkpHistory(tx, w);
      const card = await stockCard(w, w.item.id, { from: day('06-01'), to: day('07-31') });
      expect(card.opening).toEqual({ qty: 0, value: 0 });
      expect(card.closing).toEqual({ qty: 200_000, value: 2_400_000_000 });
      expect(card.valueAvailableFrom).toBeNull();
      expect(card.rows.map((r: any) => [r.movementType, r.qty, r.valueDelta, r.balanceQty, r.balanceValue])).toEqual([
        ['In', 100_000, 1_000_000_000, 100_000, 1_000_000_000],
        ['TransferOut', -40_000, 0, 60_000, 1_000_000_000],
        ['TransferIn', 40_000, 0, 100_000, 1_000_000_000],
        ['In', 100_000, 1_400_000_000, 200_000, 2_400_000_000],
      ]);

      // From the middle: the opening is the as-of figure of the day before.
      const july = await stockCard(w, w.item.id, { from: day('07-01'), to: day('07-31') });
      expect(july.opening).toEqual({ qty: 100_000, value: 1_000_000_000 });
      expect(july.rows).toHaveLength(1);
    });
  });

  it('a warehouse card moves its quantity and shows row values without a value balance', async () => {
    await inWorld(async (tx, w) => {
      await gkpHistory(tx, w);
      const card = await stockCard(w, w.item.id, { from: day('06-01'), to: day('07-31'), warehouseId: w.warehouseB.id });
      expect(card.opening).toEqual({ qty: 0, value: null });
      expect(card.closing).toEqual({ qty: 40_000, value: null });
      expect(card.rows.map((r: any) => [r.movementType, r.qty, r.balanceQty, r.balanceValue])).toEqual([['TransferIn', 40_000, 40_000, null]]);
    });
  });

  it('a stock card across the baseline: no value before it, valued from the baseline row on', async () => {
    await inWorld(async (tx, w) => {
      await branWithBaseline(tx, w);
      const card = await stockCard(w, w.bran.id, { from: day('02-01'), to: day('03-31') });
      expect(card.valueAvailableFrom).toBe(day('03-01'));
      expect(card.opening).toEqual({ qty: 0, value: null });
      expect(card.closing).toEqual({ qty: 1_000, value: 6_000_000 });
      expect(card.rows.map((r: any) => [r.movementType, r.balanceQty, r.balanceValue])).toEqual([
        ['In', 1_000, null],
        ['Revaluation', 1_000, 6_000_000],
      ]);
    });
  });

  it('value no warehouse holds is in the grand total and on its own in the snapshot and the daily report', async () => {
    await inWorld(async (tx, w) => {
      await gkpHistory(tx, w);
      const on = day('07-10');
      const before = await snapshot(on);
      // Value on an item without stock (as a baseline row can leave it): no warehouse holds it.
      await postRevaluation(tx, {
        itemId: w.bran.id, date: startOfBusinessDay(day('07-05')), fiscalYearId: w.fyId, createdById: w.userId,
        delta: 5_000_000, referenceType: 'ValuationBaseline', wholeToInventory: true,
        notes: 'Nilai tanpa stok (fixture)',
      });
      const after = await snapshot(on);
      expect(after.body.unassignedValue - before.body.unassignedValue).toBeCloseTo(5_000_000, 2);
      expect(after.body.grandTotalValue - before.body.grandTotalValue).toBeCloseTo(5_000_000, 2);
      const sumWarehouses = (ws: SnapWarehouse[]) => ws.reduce((s, x) => s + x.totalValue, 0);
      expect(sumWarehouses(after.warehouses) + after.body.unassignedValue).toBeCloseTo(after.body.grandTotalValue, 2);

      const daily = await callRoute(operationalRouter, 'get', '/daily', { query: { date: on }, userId: w.userId });
      expect(daily.status, JSON.stringify(daily.body)).toBe(200);
      const stock = daily.body.stock as { summary: { grandTotalValue: number; unassignedValue: number }; warehouses: { totalValue: number }[] };
      expect(stock.summary).toMatchObject({ grandTotalValue: after.body.grandTotalValue, unassignedValue: after.body.unassignedValue });
      const dailyWarehouses = stock.warehouses.reduce((s, x) => s + x.totalValue, 0);
      expect(dailyWarehouses + stock.summary.unassignedValue).toBeCloseTo(stock.summary.grandTotalValue, 2);
    });
  });

  it('refuses a reversed or too long range', async () => {
    await inWorld(async (_tx, w) => {
      const reversed = await callRoute(itemsRouter, 'get', '/:id/stock-card', { params: { id: w.item.id }, query: { from: day('07-01'), to: day('06-01') }, userId: w.viewer.userId, role: w.viewer.role });
      const long = await callRoute(itemsRouter, 'get', '/:id/stock-card', { params: { id: w.item.id }, query: { from: day('01-01'), to: `${YEAR + 1}-01-02` }, userId: w.viewer.userId, role: w.viewer.role });
      expect([reversed.status, long.status]).toEqual([400, 400]);
    });
  });
});
