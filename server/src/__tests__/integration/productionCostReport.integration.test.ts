/**
 * Integration test: the production cost report and the run detail read what the run posted (E6-R12,
 * plan step 9 PR-9.M1), on fixtures made here inside a rollback transaction
 * (helpers/productionFixture.ts), fiscal year 2421:
 * - the PRD acceptance: gabah 10.000 kg (60 jt) + karung 400 pcs (1,2 jt) -> beras 6.500 kg:
 *   material 9.230,77/kg, packaging 184,62/kg (karung is not on the kg basis, owner default #10),
 *   yield 65%; the run detail shows the same figures;
 * - a menir run from broken rice (3 jt) with no main output is a row of its own and in the total
 *   sums, but not in the total yield and per-kg figures (they stay the rice run's);
 * - a main output in pcs (alone or next to rice) keeps its run out of every yield and per-kg figure;
 * - conversion = the credit on the conversion account in the run's journals: a manual HPP run
 *   (credit = cost rows) and a run whose cost rows the journal never credited (pre-E6-R7 shape: 0);
 *   after a remap of PRODUCTION_CONVERSION the runs posted before it keep their credit, also one
 *   edited afterwards (its -R1 revision credits the new account);
 * - a June run of PK 10.000 kg at 6.000, opened in October after the average moved: 60 jt;
 * - the warehouse filter, an invalid date (400), and a 5.000-ledger-row volume run.
 * Each stock scenario ends with assertLedgerInvariant (warehouses included) and stored balances = ALE.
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
import operationalRouter from '../../routes/reports/operational';
import productionRunsRouter from '../../routes/inventory/productionRuns';
import {
  createProductionWorld,
  assertBalancesMatchAle,
  hppOverrideActor,
  HPP_REASON,
  type ProductionWorld,
} from '../helpers/productionFixture';
import { seedStock } from '../helpers/inventoryFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 9 §6.3). */
const Y = 2421;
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

/** The world plus broken rice and menir (kg), for the run without a main output, and a 5 kg pack (pcs). */
interface CostWorld extends ProductionWorld {
  broken: { id: string };
  menir: { id: string };
  pack: { id: string };
}

async function inWorld(fn: (tx: Tx, w: CostWorld) => Promise<void>, opts: { balances?: boolean } = {}) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const base = await createProductionWorld(tx, Y);
        const item = (label: string, unit = 'Kg') => tx.inventoryItem.create({
          data: { code: `IT-9M1-${label}-${Date.now()}`, name: `IT-9.M1 ${label}`, unit, isActive: true, accountId: base.accounts.inventory.id },
        });
        const w: CostWorld = { ...base, broken: await item('BROKEN'), menir: await item('MENIR'), pack: await item('PACK', 'Pcs') };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [...Object.values(w.items).map((i) => i.id), w.broken.id, w.menir.id, w.pack.id], { warehouses: true });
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

const seed = (tx: Tx, w: CostWorld, itemId: string, qty: number, avg: number, date: string, warehouse: 'A' | 'B' = 'A') =>
  seedStock(tx, { itemId, warehouseId: (warehouse === 'A' ? w.warehouseA : w.warehouseB).id, qty, avg, date, userId: w.userId });

async function submit(tx: Tx, w: CostWorld, date: string, body: Omit<SubmitProductionRunInput, 'date' | 'warehouseId'>, opts: { warehouse?: 'A' | 'B'; override?: boolean } = {}) {
  const warehouseId = (opts.warehouse === 'B' ? w.warehouseB : w.warehouseA).id;
  const actor = opts.override ? await hppOverrideActor(tx) : {};
  const run = await submitProductionRunInTx(tx, { date, warehouseId, ...body }, w.userId, actor);
  expect(run).not.toBeNull();
  return run!;
}

async function report(start: string, end: string, warehouseId?: string) {
  const query: Record<string, string> = { startDate: day(start), endDate: day(end) };
  if (warehouseId) query.warehouseId = warehouseId;
  const res = await callRoute(operationalRouter, 'get', '/production-cost-summary', { query });
  expect(res.status).toBe(200);
  return res.body;
}

async function detail(runId: string, userId: string) {
  const res = await callRoute(productionRunsRouter, 'get', '/:id', { params: { id: runId }, userId });
  expect(res.status).toBe(200);
  return res.body;
}

const runRow = (body: any, runId: string) => body.runs.find((r: any) => r.runId === runId);

d('production cost report from postings (E6-R12)', () => {
  it('gabah + karung -> beras: material 9.230,77/kg, packaging 184,62/kg, yield 65%; a menir run without a main output is in the total', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 10_000, 6_000, day('03-01'));
      await seed(tx, w, w.items.karung.id, 400, 3_000, day('03-01'));
      await seed(tx, w, w.broken.id, 1_000, 3_000, day('03-01'));
      const beras = await submit(tx, w, day('03-05'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }, { itemId: w.items.karung.id, quantity: 400 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 6_500 }],
        costs: [w.standards.konversi],
      });
      // No main output: menir at NRV 4.000 (2,4 jt) out of 3 jt of broken rice, the rest a loss.
      const menir = await submit(tx, w, day('03-06'), {
        inputs: [{ itemId: w.broken.id, quantity: 1_000 }],
        outputs: [{ itemId: w.menir.id, quantity: 600, unitPrice: 4_000, isByProduct: true }],
      });

      const march = await report('03-01', '03-31');
      expect(runRow(march, beras.id)).toMatchObject({
        withoutMainOutput: false, inputKg: 10_000, inputRp: 61_200_000, materialRp: 60_000_000, packagingRp: 1_200_000,
        mainKg: 6_500, mainRp: 64_200_000, conversionCostRp: 3_000_000, yieldPct: 65,
        rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, inputPerKg: 6_000, glPerKg: 9_876.92,
      });
      expect(runRow(march, menir.id)).toMatchObject({
        withoutMainOutput: true, outputName: 'Tanpa hasil utama', byproductNames: ['IT-9.M1 MENIR'],
        inputKg: 1_000, materialRp: 3_000_000, mainKg: 0, byproductKg: 600, byproductRp: 2_400_000,
        conversionCostRp: 0, yieldPct: null, rawMaterialPerKg: null, glPerKg: null,
      });
      expect(march.summary.map((g: any) => [g.outputName, g.withoutMainOutput, g.runCount])).toEqual([
        ['IT-6.1a BERAS', false, 1],
        ['Tanpa hasil utama', true, 1],
      ]);
      // The menir run is in the sums; the ratios stay the rice run's (no 0% yield, no menir value per kg of rice).
      expect(march.total).toMatchObject({
        runCount: 2, inputKg: 11_000, materialRp: 63_000_000, packagingRp: 1_200_000, mainKg: 6_500,
        byproductKg: 600, conversionCostRp: 3_000_000,
        yieldPct: 65, rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, glPerKg: 9_876.92,
      });
      expect(march.meta).toEqual({ basis: 'posted', runsWithoutMainOutput: 1, runsWithNonMassMainOutput: 0 });

      // The run detail reads the same figures.
      const run = await detail(beras.id, w.userId);
      expect(run.glSummary).toMatchObject({
        inputQty: 10_400, inputKg: 10_000, inputValue: 61_200_000, materialValue: 60_000_000, packagingValue: 1_200_000,
        mainKg: 6_500, mainValue: 64_200_000, conversionCredit: 3_000_000, conversionDiff: 3_000_000,
        rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, yieldPct: 65,
      });
      const menirRun = await detail(menir.id, w.userId);
      expect(menirRun.glSummary).toMatchObject({ mainKg: 0, byproductKg: 600, conversionDiff: -600_000, rawMaterialPerKg: null, yieldPct: null });
    });
  });

  it('a main output in pcs keeps its run out of the yield and per-kg figures, alone or next to rice', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 3_000, 6_000, day('05-01'));
      const rice = await submit(tx, w, day('05-05'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 650 }],
      });
      const packs = await submit(tx, w, day('05-06'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.pack.id, quantity: 130 }],
      });
      const mixed = await submit(tx, w, day('05-07'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 600 }, { itemId: w.pack.id, quantity: 10 }],
      });

      const may = await report('05-01', '05-31');
      expect(runRow(may, rice.id)).toMatchObject({ nonMassMainOutput: false, yieldPct: 65, rawMaterialPerKg: 9_230.77, glPerKg: 9_230.77 });
      for (const id of [packs.id, mixed.id]) {
        expect(runRow(may, id)).toMatchObject({
          nonMassMainOutput: true, materialRp: 6_000_000, yieldPct: null, rawMaterialPerKg: null, packagingPerKg: null, glPerKg: null,
        });
      }
      expect(runRow(may, mixed.id).mainKg).toBe(600);
      expect(may.total).toMatchObject({
        runCount: 3, inputKg: 3_000, materialRp: 18_000_000, mainKg: 1_250,
        yieldPct: 65, rawMaterialPerKg: 9_230.77, glPerKg: 9_230.77,
      });
      expect(may.meta).toMatchObject({ runsWithoutMainOutput: 0, runsWithNonMassMainOutput: 2 });
      expect((await detail(mixed.id, w.userId)).glSummary).toMatchObject({ nonMassMainOutput: true, mainKg: 600, glPerKg: null, yieldPct: null });
    });
  });

  it('conversion is the conversion account credit of the run\'s journals, not its cost rows, also after a remap', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 3_000, 6_000, day('04-01'));
      // A manual HPP under the computed one: the conversion is still credited in full (E6-R7).
      const manual = await submit(tx, w, day('04-05'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 650 }],
        costs: [w.standards.konversi],
        hppOverride: 9_000,
        hppOverrideReason: HPP_REASON,
      }, { override: true });
      // Before E6-R7 an override capped the credit at the value difference: cost rows of 300.000
      // next to a journal without a conversion line.
      const legacy = await submit(tx, w, day('04-06'), {
        inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 650 }],
      });
      await tx.productionRunCost.create({
        data: { productionRunId: legacy.id, description: 'Konversi (lama)', costSide: 'InputSide', basis: 'InputQty', rate: 300, qtyBasis: 1_000, totalAmount: 300_000 },
      });

      const april = await report('04-01', '04-30');
      expect(runRow(april, manual.id)).toMatchObject({ conversionCostRp: 300_000, mainRp: 5_850_000, materialRp: 6_000_000 });
      expect(runRow(april, legacy.id)).toMatchObject({ conversionCostRp: 0, mainRp: 6_000_000 });
      expect(april.total.conversionCostRp).toBe(300_000);
      expect((await detail(legacy.id, w.userId)).glSummary.conversionCredit).toBe(0);
      expect((await detail(manual.id, w.userId)).glSummary.conversionCredit).toBe(300_000);

      // PRODUCTION_CONVERSION moves to another account: the manual run posted before keeps its
      // credit, and a run edited afterwards credits the new account on its -R1 revision (less rice, same conversion).
      const body = { inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 650 }], costs: [w.standards.konversi] };
      const edited = await submit(tx, w, day('04-07'), body);
      const moved = await tx.account.create({
        data: { name: 'IT-9.M1 CONV2', accountNumber: `IT-9M1-CONV2-${Date.now()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
      });
      await tx.systemAccountMapping.deleteMany({ where: { role: 'PRODUCTION_CONVERSION' } });
      await tx.systemAccountMapping.create({ data: { role: 'PRODUCTION_CONVERSION', accountId: moved.id } });
      systemAccounts.invalidateCache();
      const lessRice = { ...body, outputs: [{ itemId: w.items.beras.id, quantity: 640 }] };
      await editProductionRunInTx(tx, edited.id, { ...lessRice, date: day('04-07'), warehouseId: w.warehouseA.id }, w.userId);
      const revision = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${edited.runNumber}-R1` }, include: { items: true } });
      expect(revision.items.find((i) => i.accountId === moved.id)).toMatchObject({ credit: expect.anything() });

      const remapped = await report('04-01', '04-30');
      expect(runRow(remapped, manual.id).conversionCostRp).toBe(300_000);
      expect(runRow(remapped, edited.id).conversionCostRp).toBe(300_000);
      expect(runRow(remapped, legacy.id).conversionCostRp).toBe(0);
      expect(remapped.total.conversionCostRp).toBe(600_000);
      expect((await detail(manual.id, w.userId)).glSummary.conversionCredit).toBe(300_000);
    });
  });

  it('a June run of PK 10.000 kg at 6.000 opened in October after the average moved shows 60 jt', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.pk.id, 10_000, 6_000, day('06-01'));
      const june = await submit(tx, w, day('06-10'), {
        inputs: [{ itemId: w.items.pk.id, quantity: 10_000 }],
        outputs: [{ itemId: w.items.beras.id, quantity: 8_000 }],
      });
      await seed(tx, w, w.items.pk.id, 5_000, 9_000, day('07-01'));
      const pk = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.items.pk.id } });
      expect(Number(pk.averageCost)).toBe(9_000);

      const report_ = await report('06-01', '06-30');
      expect(runRow(report_, june.id)).toMatchObject({ materialRp: 60_000_000, inputKg: 10_000, rawMaterialPerKg: 7_500, yieldPct: 80 });
      const run = await detail(june.id, w.userId);
      expect(run.glSummary).toMatchObject({ inputValue: 60_000_000, mainValue: 60_000_000 });
      expect(Number(run.totalMaterialCost)).toBe(60_000_000);
    });
  });

  it('filters by the main output warehouse', async () => {
    await inWorld(async (tx, w) => {
      await seed(tx, w, w.items.gkp.id, 1_000, 6_000, day('08-01'), 'A');
      await seed(tx, w, w.items.gkp.id, 1_000, 6_000, day('08-01'), 'B');
      const a = await submit(tx, w, day('08-05'), { inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 650 }] });
      const b = await submit(tx, w, day('08-05'), { inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 600 }] }, { warehouse: 'B' });
      const onlyB = await report('08-01', '08-31', w.warehouseB.id);
      expect(onlyB.runs.map((r: any) => r.runId)).toEqual([b.id]);
      expect(onlyB.total).toMatchObject({ runCount: 1, mainKg: 600 });
      const all = await report('08-01', '08-31');
      expect(all.runs.map((r: any) => r.runId).sort()).toEqual([a.id, b.id].sort());
    });
  });

  it('rejects an invalid date with 400', async () => {
    const res = await callRoute(operationalRouter, 'get', '/production-cost-summary', { query: { startDate: 'not-a-day' } });
    expect(res.status).toBe(400);
  });

  it('volume: 1.000 runs with five ledger rows each (5.000 rows) in one month', async () => {
    await inWorld(async (tx, w) => {
      const fy = await tx.fiscalYear.findFirstOrThrow({ where: { startDate: new Date(day('01-01')) } });
      const date = new Date(day('09-15'));
      const t = `IT9M1${Date.now().toString(36).toUpperCase()}`;
      await seed(tx, w, w.items.gkp.id, 10_000, 6_000, day('09-01'));
      await seed(tx, w, w.items.karung.id, 1_000, 1_000, day('09-01'));
      await tx.$executeRaw`
        INSERT INTO production_runs (id, run_number, date, fiscal_year_id, created_by_id, updated_at)
        SELECT gen_random_uuid()::text, ${t}::text || '-' || g, ${date}, ${fy.id}, ${w.userId}, now() FROM generate_series(1, 1000) g`;
      await tx.$executeRaw`
        INSERT INTO production_run_items (id, production_run_id, item_id, line_type, quantity, is_by_product)
        SELECT gen_random_uuid()::text, pr.id, x.item_id, x.line_type, x.qty, x.bp
          FROM production_runs pr
          CROSS JOIN (VALUES (${w.items.gkp.id}, 'Input', 10, false), (${w.items.karung.id}, 'Input', 1, false),
                             (${w.items.beras.id}, 'Output', 6.5, false), (${w.items.bekatul.id}, 'Output', 0.5, true)) AS x(item_id, line_type, qty, bp)
         WHERE pr.run_number LIKE ${t}::text || '-%'`;
      // Per run: gabah 10 kg out (60.000), karung 1 pcs out (1.000), beras 6,5 kg in (63.000), bekatul 0,5 kg in (1.000).
      await tx.$executeRaw`
        INSERT INTO stock_movements (id, movement_number, date, item_id, warehouse_id, movement_type, quantity, unit_cost, total_value, value_delta,
                                     reference_type, reference_id, reference_number, fiscal_year_id, created_by_id, updated_at)
        SELECT gen_random_uuid()::text, 'SM-' || pr.run_number || '-' || x.n, ${date}, x.item_id, ${w.warehouseA.id}, x.mt::"StockMovementType", x.qty,
               abs(x.value) / x.qty, abs(x.value), x.value, 'ProductionRun', pr.id, pr.run_number, ${fy.id}, ${w.userId}, now()
          FROM production_runs pr
          CROSS JOIN (VALUES (1, ${w.items.gkp.id}, 'Out', 10, -60000), (2, ${w.items.karung.id}, 'Out', 1, -1000),
                             (3, ${w.items.beras.id}, 'In', 6.5, 63000), (4, ${w.items.bekatul.id}, 'In', 0.5, 1000)) AS x(n, item_id, mt, qty, value)
         WHERE pr.run_number LIKE ${t}::text || '-%'`;
      for (const [itemId, qty, value] of [
        [w.items.gkp.id, -10_000, -60_000_000], [w.items.karung.id, -1_000, -1_000_000],
        [w.items.beras.id, 6_500, 63_000_000], [w.items.bekatul.id, 500, 1_000_000],
      ] as const) {
        await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock + ${qty}, stock_value = stock_value + ${value},
                               average_cost = CASE WHEN current_stock + ${qty} > 0 THEN (stock_value + ${value}) / (current_stock + ${qty}) ELSE average_cost END
                              WHERE id = ${itemId}`;
        await tx.$executeRaw`
          INSERT INTO inventory_stocks (id, item_id, warehouse_id, current_stock, updated_at) VALUES (gen_random_uuid()::text, ${itemId}, ${w.warehouseA.id}, ${qty}, now())
          ON CONFLICT (item_id, warehouse_id) DO UPDATE SET current_stock = inventory_stocks.current_stock + ${qty}`;
      }
      // The run journals JV-<run>: CR gabah 60.000, CR karung 1.000, DR beras 63.000, DR bekatul 1.000, CR conversion 3.000.
      await tx.$executeRaw`
        INSERT INTO journal_entries (id, entry_number, date, status, fiscal_year_id, created_by, updated_at)
        SELECT gen_random_uuid()::text, 'JV-' || pr.run_number, ${date}, 'Submitted'::"DocumentStatus", ${fy.id}, ${w.userId}, now()
          FROM production_runs pr WHERE pr.run_number LIKE ${t}::text || '-%'`;
      await tx.$executeRaw`
        INSERT INTO accounting_ledger_entries (id, date, account_id, debit, credit, reference_type, reference_id, fiscal_year_id)
        SELECT gen_random_uuid()::text, je.date, x.account_id, x.debit, x.credit, 'JournalEntry', je.id, ${fy.id}
          FROM journal_entries je
          CROSS JOIN (VALUES (${w.accounts.inventory.id}, 0, 60000), (${w.accounts.inventory.id}, 0, 1000), (${w.accounts.inventory.id}, 63000, 0),
                             (${w.accounts.inventory.id}, 1000, 0), (${w.accounts.conversion.id}, 0, 3000)) AS x(account_id, debit, credit)
         WHERE je.entry_number LIKE 'JV-' || ${t}::text || '-%'`;
      const rows = await tx.accountingLedgerEntry.count({ where: { fiscalYearId: fy.id, date } });
      expect(rows).toBe(5_000);

      const september = await report('09-01', '09-30');
      expect(september.runs).toHaveLength(1_000);
      expect(september.summary).toHaveLength(1);
      expect(september.total).toMatchObject({
        runCount: 1_000, inputKg: 10_000, materialRp: 60_000_000, packagingRp: 1_000_000, mainKg: 6_500, mainRp: 63_000_000,
        byproductKg: 500, byproductRp: 1_000_000, conversionCostRp: 3_000_000, yieldPct: 65,
        rawMaterialPerKg: 9_230.77, packagingPerKg: 153.85,
      });
    }, { balances: false });
  });
});
