/**
 * Integration test: the production dashboard and the production section of the daily report (E6-R13,
 * plan step 9 PR-9.M2), on fixtures made here inside a rollback transaction
 * (helpers/productionFixture.ts), fiscal year 2422:
 * - the PRD acceptance of the dashboard: 7 SKUs, 10.000 kg of main output at a net cost of 100 jt,
 *   the top five 8.000 kg -> 10.000/kg (the divider no longer stops at the five products shown);
 *   a by-product does not enter the main output; the per-kg figure counts only runs on the production
 *   cost report's kg basis (a run without kg of input stays out) and is null in a month without one;
 * - the PRD acceptance of the daily report: a 10.000 kg run at 60% and a 100 kg run at 40% ->
 *   avgYield 59,8% (weighted by kg), bekatul and sekam listed as by-products, a run without a kg
 *   yield not counted as 0%;
 * - a volume run: 1.000 runs (5.000 run lines) on one day, read by both routes.
 * Each stock scenario ends with assertLedgerInvariant (warehouses included) and stored balances = ALE.
 * The routes read production documents, not the GL, and lane D has no assertReportsAgree yet (9.F1).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { submitProductionRunInTx, type SubmitProductionRunInput } from '../../services/productionRunSubmit';
import operationalRouter from '../../routes/reports/operational';
import inventoryDashboardRouter from '../../routes/inventory/dashboard';
import { createProductionWorld, assertBalancesMatchAle, type ProductionWorld } from '../helpers/productionFixture';
import { seedStock } from '../helpers/inventoryFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 9 §6.3). */
const Y = 2422;
const day = (md: string) => `${Y}-${md}`;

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

/** The world plus seven rice SKUs, sekam (kg) and a pack (pcs). */
interface DashWorld extends ProductionWorld {
  skus: Array<{ id: string; name: string }>;
  sekam: { id: string; name: string };
  pack: { id: string; name: string };
}

async function inWorld(fn: (tx: Tx, w: DashWorld) => Promise<void>, opts: { balances?: boolean } = {}) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const base = await createProductionWorld(tx, Y);
        const item = (label: string, unit = 'Kg') => tx.inventoryItem.create({
          data: { code: `IT-9M2-${label}-${Date.now()}`, name: `IT-9.M2 ${label}`, unit, isActive: true, accountId: base.accounts.inventory.id },
        });
        const skus = [];
        for (let i = 1; i <= 7; i++) skus.push(await item(`SKU${i}`));
        const w: DashWorld = { ...base, skus, sekam: await item('SEKAM'), pack: await item('PACK', 'Pcs') };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [...Object.values(w.items).map((i) => i.id), ...skus.map((s) => s.id), w.sekam.id, w.pack.id], { warehouses: true });
        if (opts.balances !== false) await assertBalancesMatchAle(tx, w);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 180000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const seed = (tx: Tx, w: DashWorld, itemId: string, qty: number, avg: number, date: string) =>
  seedStock(tx, { itemId, warehouseId: w.warehouseA.id, qty, avg, date, userId: w.userId });

async function submit(tx: Tx, w: DashWorld, date: string, body: Omit<SubmitProductionRunInput, 'date' | 'warehouseId'>) {
  const run = await submitProductionRunInTx(tx, { date, warehouseId: w.warehouseA.id, ...body }, w.userId, {});
  expect(run).not.toBeNull();
  return run!;
}

async function dashboard(start: string, end: string) {
  const res = await callRoute(inventoryDashboardRouter, 'get', '/production', { query: { startDate: day(start), endDate: day(end) } });
  expect(res.status).toBe(200);
  return res.body;
}

async function daily(md: string) {
  const res = await callRoute(operationalRouter, 'get', '/daily', { query: { date: day(md) } });
  expect(res.status).toBe(200);
  return res.body;
}

d('production dashboard and daily production (E6-R13)', () => {
  it('dashboard: 7 SKU 10.000 kg at 100 jt, top five 8.000 kg -> 10.000/kg; a by-product is not main output', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 20_000, 5_000, day('04-01'));
      const qty = [2_000, 1_800, 1_600, 1_400, 1_200, 1_000, 1_000];
      for (const [i, q] of qty.entries()) {
        // 2 kg of paddy at 5.000 per kg of rice: 10.000/kg, 100 jt in total.
        await submit(tx, w, day(`04-${String(10 + i).padStart(2, '0')}`), {
          inputs: [{ itemId: w.items.gkp.id, quantity: q * 2 }],
          outputs: [{ itemId: w.skus[i].id, quantity: q }],
        });
      }
      const april = await dashboard('04-01', '04-30');
      expect(april.loadedHpp).toMatchObject({
        totalMaterialCost: 100_000_000, totalLoadedHpp: 100_000_000, avgLoadedHppPerKg: 10_000,
        runsWithHppCount: 7, totalMainKg: 10_000, runsOnKgBasis: 7,
      });
      expect(april.loadedHpp.perProduct.map((p: any) => p.totalQty)).toEqual([2_000, 1_800, 1_600, 1_400, 1_200]);
      expect(april.loadedHpp.perProduct.reduce((s: number, p: any) => s + p.totalQty, 0)).toBe(8_000);

      // May: gabah 10.000 kg (60 jt) -> beras 6.000 kg + bekatul 1.000 kg at NRV 2.000 (2 jt).
      await seed(tx, w, w.items.gkp.id, 10_000, 6_000, day('05-01'));
      await submit(tx, w, day('05-12'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }],
        outputs: [
          { itemId: w.items.beras.id, quantity: 6_000 },
          { itemId: w.items.bekatul.id, quantity: 1_000, unitPrice: 2_000, isByProduct: true },
        ],
      });
      const may = await dashboard('05-01', '05-31');
      expect(may.loadedHpp).toMatchObject({
        totalMaterialCost: 60_000_000, totalByproductValue: 2_000_000, totalLoadedHpp: 58_000_000,
        totalMainKg: 6_000, avgLoadedHppPerKg: 9_666.67, runsWithHppCount: 1,
      });
      expect(may.loadedHpp.perProduct).toEqual([expect.objectContaining({ itemId: w.items.beras.id, totalQty: 6_000, runs: 1 })]);
    });
  });

  it('daily report: 10.000 kg at 60% and 100 kg at 40% -> avgYield 59,8%; bekatul and sekam listed; no 0% for a run without kg', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 10_100, 6_000, day('06-01'));
      await seed(tx, w, w.items.karung.id, 10, 3_000, day('06-01'));
      const big = await submit(tx, w, day('06-15'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }],
        outputs: [
          { itemId: w.items.beras.id, quantity: 6_000 },
          { itemId: w.items.bekatul.id, quantity: 1_000, unitPrice: 2_000, isByProduct: true },
          { itemId: w.sekam.id, quantity: 2_000, unitPrice: 500, isByProduct: true },
        ],
      });
      const small = await submit(tx, w, day('06-15'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 100 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 40 }],
      });
      // Karung in pcs -> packs in pcs: no kg, no yield.
      const packs = await submit(tx, w, day('06-15'), {
        inputs: [{ itemId: w.items.karung.id, quantity: 10 }],
        outputs: [{ itemId: w.pack.id, quantity: 10 }],
      });

      const body = await daily('06-15');
      const runs = new Map<string, any>(body.production.runs.map((r: any) => [r.runNumber, r]));
      expect(runs.size).toBe(3);
      expect(runs.get(big.runNumber)).toMatchObject({ yieldPct: 60, inputKg: 10_000, outputKg: 6_000, byProductKg: 3_000 });
      // Main output first, then the by-products (their order between them is not fixed).
      const outputs = runs.get(big.runNumber).outputs;
      expect(outputs[0]).toEqual({ itemName: 'IT-6.1a BERAS', quantity: 6_000, unit: 'Kg', isByProduct: false });
      expect(outputs.slice(1)).toHaveLength(2);
      expect(outputs.slice(1)).toEqual(expect.arrayContaining([
        { itemName: 'IT-6.1a BEKATUL', quantity: 1_000, unit: 'Kg', isByProduct: true },
        { itemName: 'IT-9.M2 SEKAM', quantity: 2_000, unit: 'Kg', isByProduct: true },
      ]));
      expect(runs.get(small.runNumber)).toMatchObject({ yieldPct: 40, inputKg: 100, outputKg: 40 });
      expect(runs.get(packs.runNumber)).toMatchObject({ yieldPct: null, inputKg: 0, outputKg: 0 });
      expect(body.production.summary).toEqual({
        totalRuns: 3, totalInputKg: 10_100, totalOutputKg: 6_040, totalByProductKg: 3_000, avgYield: 59.8, runsWithYield: 2,
      });
      // The day before has no production: no yield rather than 0%.
      const before = await daily('06-14');
      expect(before.production.summary).toMatchObject({ totalRuns: 0, avgYield: null, runsWithYield: 0 });
    });
  });

  it('dashboard per-kg figure: the cost report kg basis; null, not Rp 0, in a month without a kg run', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 10_000, 6_000, day('07-01'));
      await seed(tx, w, w.items.karung.id, 20, 3_000, day('07-01'));
      // On the kg basis: 60 jt of paddy -> 6.000 kg rice.
      await submit(tx, w, day('07-10'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 6_000 }],
      });
      // No kg of input (karung in pcs) -> 500 kg rice: in the Rp totals, not in the per-kg figure.
      await submit(tx, w, day('07-11'), {
        inputs: [{ itemId: w.items.karung.id, quantity: 10 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 500 }],
      });
      const july = await dashboard('07-01', '07-31');
      expect(july.loadedHpp).toMatchObject({
        totalLoadedHpp: 60_030_000, runsWithHppCount: 2, runsOnKgBasis: 1, totalMainKg: 6_000, avgLoadedHppPerKg: 10_000,
      });

      // August: only a pcs -> pcs packing run.
      await submit(tx, w, day('08-05'), {
        inputs: [{ itemId: w.items.karung.id, quantity: 10 }],
        outputs: [{ itemId: w.pack.id, quantity: 10 }],
      });
      const august = await dashboard('08-01', '08-31');
      expect(august.loadedHpp).toMatchObject({
        totalLoadedHpp: 30_000, runsWithHppCount: 1, runsOnKgBasis: 0, totalMainKg: 0, avgLoadedHppPerKg: null,
      });
    });
  });

  it('rejects an invalid daily date with 400', async () => {
    const res = await callRoute(operationalRouter, 'get', '/daily', { query: { date: 'not-a-day' } });
    expect(res.status).toBe(400);
  });

  it('volume: 1.000 runs with five lines each (5.000 run lines) on one day', async () => {
    await inWorld(async (tx, w) => {
      const fy = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(day('01-01')) } });
      // 12:00 WIB on 20 Sep, inside the business day and the month.
      const date = new Date(`${day('09-20')}T05:00:00Z`);
      const t = `IT9M2${Date.now().toString(36).toUpperCase()}`;
      // Per run: gabah 10 kg + karung 1 pcs -> beras 6 kg (60%), bekatul 1 kg and sekam 2 kg; 60.000 net.
      await tx.$executeRaw`
        INSERT INTO production_runs (id, run_number, date, fiscal_year_id, created_by_id, updated_at, yield_pct,
                                     total_material_cost, total_cost_input_side, total_cost_output_side, total_byproduct_value, computed_hpp)
        SELECT gen_random_uuid()::text, ${t}::text || '-' || lpad(g::text, 4, '0'), ${date}, ${fy.id}, ${w.userId}, now(), 60,
               63000, 0, 0, 3000, 10000
          FROM generate_series(1, 1000) g`;
      await tx.$executeRaw`
        INSERT INTO production_run_items (id, production_run_id, item_id, line_type, quantity, is_by_product)
        SELECT gen_random_uuid()::text, pr.id, x.item_id, x.line_type, x.qty, x.bp
          FROM production_runs pr
          CROSS JOIN (VALUES (${w.items.gkp.id}, 'Input', 10, false), (${w.items.karung.id}, 'Input', 1, false),
                             (${w.items.beras.id}, 'Output', 6, false), (${w.items.bekatul.id}, 'ByProduct', 1, true),
                             (${w.sekam.id}, 'ByProduct', 2, true)) AS x(item_id, line_type, qty, bp)
         WHERE pr.run_number LIKE ${t}::text || '-%'`;
      const lines = await tx.productionRunItem.count({ where: { productionRun: { runNumber: { startsWith: `${t}-` } } } });
      expect(lines).toBe(5_000);

      const body = await daily('09-20');
      expect(body.production.runs).toHaveLength(1_000);
      expect(body.production.runs[0].outputs.filter((o: any) => o.isByProduct)).toHaveLength(2);
      expect(body.production.summary).toEqual({
        totalRuns: 1_000, totalInputKg: 10_000, totalOutputKg: 6_000, totalByProductKg: 3_000, avgYield: 60, runsWithYield: 1_000,
      });
      const september = await dashboard('09-01', '09-30');
      expect(september.loadedHpp).toMatchObject({
        runsWithHppCount: 1_000, totalMaterialCost: 63_000_000, totalByproductValue: 3_000_000, totalLoadedHpp: 60_000_000,
        totalMainKg: 6_000, avgLoadedHppPerKg: 10_000, runsOnKgBasis: 1_000,
      });
      expect(september.loadedHpp.perProduct).toEqual([expect.objectContaining({ itemId: w.items.beras.id, runs: 1_000, totalQty: 6_000 })]);
    }, { balances: false });
  });
});
