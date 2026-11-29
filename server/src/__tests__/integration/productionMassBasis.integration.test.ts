/**
 * Integration test: conversion cost bases and the yield are in kg (E6-R5, plan step 6 PR-6.10a), on
 * fixtures made here inside a rollback transaction (helpers/productionFixture.ts), fiscal year 2119:
 * - the PRD acceptance: gabah 10.000 kg + karung 400 pcs, 300/kg on the input, beras 6.500 kg ->
 *   conversion 3.000.000 on a 10.000 kg basis (CR conversion 3.000.000), run and line yield 65%;
 *   OEE keeps the raw quantities;
 * - 2 Ton + 500 kg of input -> a 2.500 kg basis, 750.000 at 300/kg;
 * - pcs-only input with an InputQty cost, and a karung-only main output with an OutputQty cost, are
 *   refused PRODUCTION_BASIS_NO_MASS; a Fixed cost on the same run passes;
 * - an edit costs on the kg basis too;
 * - a kg yield above the numeric(5,2) range (Air 1.000 Liter + Tepung 20 Kg -> 1.000 Kg) is stored
 *   null instead of overflowing the column;
 * - the list summary weights each run's yield by its input kg (2 Ton at 65% + 1.000 kg at 50% -> 60%).
 * Each scenario ends with assertLedgerInvariant (warehouses included) and stored balances = ALE.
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
import { editProductionRunInTx } from '../../services/productionRunEdit';
import { PRODUCTION_BASIS_NO_MASS } from '../../services/production/productionCosting';
import productionRunsRouter from '../../routes/inventory/productionRuns';
import {
  createProductionWorld,
  seedWorldStock,
  worldDate,
  journalLinesByRole,
  assertBalancesMatchAle,
  createCostStandard,
  type ProductionWorld,
} from '../helpers/productionFixture';
import { seedStock } from '../helpers/inventoryFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const YEAR = 2119;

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

/** The world plus a Ton item, all on the fixture's inventory account. */
interface MassWorld extends ProductionWorld {
  gkpTon: { id: string };
  air: { id: string };
}

async function inWorld(fn: (tx: Tx, world: MassWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const base = await createProductionWorld(tx, YEAR);
        const gkpTon = await tx.inventoryItem.create({
          data: { code: `IT-610A-TON-${Date.now()}`, name: 'IT-6.10a GKP ton', unit: 'Ton', isActive: true, accountId: base.accounts.inventory.id },
        });
        const air = await tx.inventoryItem.create({
          data: { code: `IT-610A-LTR-${Date.now()}`, name: 'IT-6.10a air', unit: 'Liter', isActive: true, accountId: base.accounts.inventory.id },
        });
        const world: MassWorld = { ...base, gkpTon, air };
        await fn(tx, world);
        await assertLedgerInvariant(tx, [...Object.values(world.items).map((i) => i.id), gkpTon.id, air.id], { warehouses: true });
        await assertBalancesMatchAle(tx, world);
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

let savepointSeq = 0;

/** The refusal `fn` throws, inside a savepoint so whatever it wrote first is rolled back as a route's transaction would be. */
async function refusalOf(tx: Tx, fn: () => Promise<unknown>): Promise<Error & { code?: string }> {
  const name = `pmb_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    return e as Error & { code?: string };
  }
  throw new Error('expected a refusal');
}

/** A 'Giling' cost line from a master standard of that basis and rate (E6-R6). */
const giling = (tx: Tx, basis: 'InputQty' | 'OutputQty' | 'Fixed', rate: number) => createCostStandard(tx, { name: 'Giling', basis, rate });

async function submit(tx: Tx, w: ProductionWorld, body: Omit<SubmitProductionRunInput, 'date' | 'warehouseId'>) {
  const run = await submitProductionRunInTx(tx, { date: worldDate(w), warehouseId: w.warehouseA.id, ...body }, w.userId);
  expect(run).not.toBeNull();
  return run!;
}

async function storedRun(tx: Tx, runId: string) {
  const run = await tx.productionRun.findUniqueOrThrow({ where: { id: runId }, include: { items: true, runCosts: true } });
  return {
    yieldPct: run.yieldPct == null ? null : run.yieldPct.toFixed(2),
    totalCostInputSide: run.totalCostInputSide?.toFixed(2) ?? null,
    costs: run.runCosts.map((c) => ({ qtyBasis: c.qtyBasis.toFixed(3), totalAmount: c.totalAmount.toFixed(2) })),
    lineYield: (itemId: string) => {
      const line = run.items.find((i) => i.itemId === itemId)!;
      return line.yieldPct == null ? null : line.yieldPct.toFixed(2);
    },
  };
}

d('production kg basis and yield (PR-6.10a)', () => {
  it('gabah 10.000 kg + karung 400 pcs at 300/kg, beras 6.500 kg: conversion 3.000.000, yield 65%', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      await seedWorldStock(tx, w, 'karung', 400, 1_000);
      const run = await submit(tx, w, {
        inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }, { itemId: w.items.karung.id, quantity: 400 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 6_500 }],
        costs: [await giling(tx, 'InputQty', 300)],
      });

      const stored = await storedRun(tx, run.id);
      expect(stored.costs).toEqual([{ qtyBasis: '10000.000', totalAmount: '3000000.00' }]);
      expect(stored.totalCostInputSide).toBe('3000000.00');
      expect(stored.yieldPct).toBe('65.00');
      expect(stored.lineYield(w.items.beras.id)).toBe('65.00');
      expect(stored.lineYield(w.items.karung.id)).toBeNull();

      // Materials 60.000.000 + 400.000, conversion 3.000.000 into beras.
      const jv = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(jv.lines.conversion).toEqual({ debit: 0, credit: 3_000_000 });
      expect(jv.lines.inventory).toEqual({ debit: 63_400_000, credit: 60_400_000 });
      expect(jv.lines.cogs).toBeUndefined();
    });
  });

  it('2 Ton + 500 kg of input: a 2.500 kg basis', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.gkpTon.id, warehouseId: w.warehouseA.id, qty: 2, avg: 6_000_000, date: worldDate(w, '01-02'), userId: w.userId });
      await seedWorldStock(tx, w, 'gkp', 500, 6_000);
      const run = await submit(tx, w, {
        inputs: [{ itemId: w.gkpTon.id, quantity: 2 }, { itemId: w.items.gkp.id, quantity: 500 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 1_500 }, { itemId: w.items.bekatul.id, quantity: 200, unitPrice: 2_000, isByProduct: true }],
        costs: [await giling(tx, 'InputQty', 300)],
      });

      const stored = await storedRun(tx, run.id);
      expect(stored.costs).toEqual([{ qtyBasis: '2500.000', totalAmount: '750000.00' }]);
      expect(stored.yieldPct).toBe('60.00');
      expect(stored.lineYield(w.items.bekatul.id)).toBeNull();
      const jv = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(jv.lines.conversion).toEqual({ debit: 0, credit: 750_000 });
    });
  });

  it('a per-kg cost with no mass line on its side is refused; a Fixed cost passes', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'karung', 400, 1_000);
      await seedWorldStock(tx, w, 'gkp', 1_000, 6_000);

      const pcsOnly = await refusalOf(tx, async () => submit(tx, w, {
        inputs: [{ itemId: w.items.karung.id, quantity: 400 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 100 }],
        costs: [await giling(tx, 'InputQty', 300)],
      }));
      expect(pcsOnly.code).toBe(PRODUCTION_BASIS_NO_MASS);

      const sackOutput = await refusalOf(tx, async () => submit(tx, w, {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }],
        outputs: [{ itemId: w.items.karung.id, quantity: 20 }],
        costs: [await giling(tx, 'OutputQty', 100)],
      }));
      expect(sackOutput.code).toBe(PRODUCTION_BASIS_NO_MASS);

      // Nothing was written by the refused runs.
      const karung = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.items.karung.id } });
      expect(karung.currentStock.toFixed(3)).toBe('400.000');

      const run = await submit(tx, w, {
        inputs: [{ itemId: w.items.karung.id, quantity: 400 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 100 }],
        costs: [await giling(tx, 'Fixed', 50_000)],
      });
      const stored = await storedRun(tx, run.id);
      expect(stored.costs).toEqual([{ qtyBasis: '1.000', totalAmount: '50000.00' }]);
      expect(stored.yieldPct).toBeNull();
    });
  });

  it('an edit costs on the kg basis: adding karung leaves the conversion and the yield on the kg lines', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      await seedWorldStock(tx, w, 'karung', 400, 1_000);
      const run = await submit(tx, w, {
        inputs: [{ itemId: w.items.gkp.id, quantity: 8_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 5_000 }],
        costs: [await giling(tx, 'InputQty', 300)],
      });
      expect((await storedRun(tx, run.id)).costs).toEqual([{ qtyBasis: '8000.000', totalAmount: '2400000.00' }]);

      await editProductionRunInTx(tx, run.id, {
        date: worldDate(w),
        warehouseId: w.warehouseA.id,
        inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }, { itemId: w.items.karung.id, quantity: 400 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 6_500 }],
        costs: [await giling(tx, 'InputQty', 300)],
      }, w.userId);

      const stored = await storedRun(tx, run.id);
      expect(stored.costs).toEqual([{ qtyBasis: '10000.000', totalAmount: '3000000.00' }]);
      expect(stored.yieldPct).toBe('65.00');
    });
  });

  it('a kg yield above the stored range is null: Air 1.000 Liter + 20 kg -> 1.000 kg posts instead of overflowing', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.air.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 10, date: worldDate(w, '01-02'), userId: w.userId });
      await seedWorldStock(tx, w, 'gkp', 20, 6_000);
      const run = await submit(tx, w, {
        inputs: [{ itemId: w.air.id, quantity: 1_000 }, { itemId: w.items.gkp.id, quantity: 20 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 1_000 }],
        costs: [await giling(tx, 'Fixed', 50_000)],
      });
      const stored = await storedRun(tx, run.id);
      expect(stored.yieldPct).toBeNull(); // 1.000 / 20 = 5000%
      expect(stored.lineYield(w.items.beras.id)).toBeNull();
    });
  });

  it('the list summary weights each run by its input kg: 2 Ton at 65% + 1.000 kg at 50% -> 60%', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.gkpTon.id, warehouseId: w.warehouseA.id, qty: 2, avg: 6_000_000, date: worldDate(w, '01-02'), userId: w.userId });
      await seedWorldStock(tx, w, 'gkp', 1_000, 6_000);
      await seedWorldStock(tx, w, 'karung', 40, 1_000);
      const tonRun = await submit(tx, w, {
        inputs: [{ itemId: w.gkpTon.id, quantity: 2 }, { itemId: w.items.karung.id, quantity: 40 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 1_300 }],
      });
      const kgRun = await submit(tx, w, {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 500 }],
      });
      expect((await storedRun(tx, tonRun.id)).yieldPct).toBe('65.00');
      expect((await storedRun(tx, kgRun.id)).yieldPct).toBe('50.00');

      const day = worldDate(w);
      const r = await callRoute(productionRunsRouter, 'get', '/summary', { query: { startDate: day, endDate: day }, userId: w.userId });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ activeCount: 2, yieldPct: 60 });
    });
  });
});
