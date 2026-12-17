/**
 * E6-R7 (PR-6.11a): a manual HPP and typed main output prices are capped at the computed cost, and
 * by-product NRV at the total cost. PRD acceptance: material 10 jt, conversion 2 jt, beras 1.000 kg.
 * Override 15.000 is refused; 11.000 with a reason puts beras in at 11 jt, credits the conversion in
 * full (2 jt) and debits the 1 jt shortfall to PRODUCTION_VARIANCE, hppManualOverride true; a line
 * price of 13.000 is refused; bekatul NRV 13 jt is refused. A manual valuation needs a reason and
 * production.hpp_override on the user who saves, posts or approves (403); an edit that keeps the
 * stored valuation, everything it is costed from and its reason needs neither. PRODUCTION_VARIANCE is needed only by a run with a variance.
 * Fixture year 2121, everything in a rollback transaction on fixtures made here.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, callRoute, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import productionRunsRouter from '../../routes/inventory/productionRuns';
import approvalsRouter from '../../routes/approvals';
import { systemAccounts } from '../../services/systemAccounts';
import { submitProductionRunInTx, type SubmitProductionRunInput } from '../../services/productionRunSubmit';
import { editProductionRunInTx } from '../../services/productionRunEdit';
import {
  PRODUCTION_HPP_ABOVE_COST,
  PRODUCTION_NRV_ABOVE_COST,
  PRODUCTION_PRICE_ABOVE_COST,
} from '../../services/production/productionCosting';
import {
  PRODUCTION_HPP_OVERRIDE_FORBIDDEN,
  PRODUCTION_HPP_REASON_REQUIRED,
} from '../../services/production/productionCostContext';
import { ACCOUNT_MAPPING_MISSING } from '../../types/systemAccounts';
import {
  createProductionWorld,
  createCostStandard,
  seedWorldStock,
  worldDate,
  journalLinesByRole,
  movementsOf,
  assertBalancesMatchAle,
  hppOverrideActor,
  HPP_REASON,
  type ProductionWorld,
  type StandardCostLine,
} from '../helpers/productionFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2121;
const IN_YEAR = { date: { gte: new Date(`${YEAR}-01-01`), lt: new Date(`${YEAR + 1}-01-01`) } };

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

interface HppWorld extends ProductionWorld {
  /** 'Konversi' 2.000.000 fixed, every warehouse. */
  conversion: StandardCostLine;
}

async function inWorld(fn: (tx: Tx, world: HppWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const base = await createProductionWorld(tx, YEAR);
        const conversion = await createCostStandard(tx, { name: 'Konversi 2 jt', basis: 'Fixed', rate: 2_000_000 });
        // Material 10 jt: GKP 2.000 kg at 5.000.
        await seedWorldStock(tx, base, 'gkp', 2_000, 5_000);
        const world = { ...base, conversion };
        await fn(tx, world);
        await assertLedgerInvariant(tx, Object.values(world.items).map((i) => i.id), { warehouses: true });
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
async function refusalOf(tx: Tx, fn: () => Promise<unknown>): Promise<Error & { code?: string; status?: number }> {
  const name = `hpp_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    return e as Error & { code?: string; status?: number };
  }
  throw new Error('expected a refusal');
}

type Output = SubmitProductionRunInput['outputs'][number];

/** GKP 2.000 kg (10 jt) + conversion 2 jt -> beras 1.000 kg at warehouse A: computed HPP 12.000. */
function body(w: HppWorld, over: Partial<SubmitProductionRunInput> = {}): SubmitProductionRunInput {
  return {
    date: worldDate(w),
    warehouseId: w.warehouseA.id,
    inputs: [{ itemId: w.items.gkp.id, quantity: 2_000 }],
    outputs: [{ itemId: w.items.beras.id, quantity: 1_000 }],
    costs: [w.conversion],
    ...over,
  };
}

const beras = (w: HppWorld, unitPrice?: number): Output => ({ itemId: w.items.beras.id, quantity: 1_000, unitPrice: unitPrice ?? null });

async function submitAs(tx: Tx, w: HppWorld, b: SubmitProductionRunInput) {
  return (await submitProductionRunInTx(tx, b, w.userId, await hppOverrideActor(tx)))!;
}

const money = (v: { toString(): string } | null | undefined) => Number(v?.toString() ?? 0).toFixed(2);

d('manual HPP, typed output prices and NRV capped at the cost (E6-R7)', () => {
  it('PRD: override 15.000 is refused, nothing posted', async () => {
    await inWorld(async (tx, w) => {
      const err = await refusalOf(tx, () => submitAs(tx, w, body(w, { hppOverride: 15_000, hppOverrideReason: HPP_REASON })));
      expect(err).toMatchObject({ code: PRODUCTION_HPP_ABOVE_COST, status: 400 });
      expect(await tx.productionRun.count({ where: IN_YEAR })).toBe(0);
    });
  });

  it('PRD: override 11.000 with a reason -> beras 11 jt, CR conversion 2 jt, DR variance 1 jt, hppManualOverride true', async () => {
    await inWorld(async (tx, w) => {
      const run = await submitAs(tx, w, body(w, { hppOverride: 11_000, hppOverrideReason: HPP_REASON }));
      const stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.hppManualOverride, stored.hppOverrideReason, money(stored.computedHpp)]).toEqual([true, HPP_REASON, '11000.00']);
      const mv = await movementsOf(tx, run.id);
      expect(mv.find((m) => m.itemId === w.items.beras.id)).toMatchObject({ type: 'In', quantity: 1_000, totalValue: 11_000_000 });
      const { lines } = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(lines).toEqual({
        inventory: { debit: 11_000_000, credit: 10_000_000 },
        conversion: { debit: 0, credit: 2_000_000 },
        variance: { debit: 1_000_000, credit: 0 },
      });
      await assertBalancesMatchAle(tx, w);
    });
  });

  it('PRD: a line price of 13.000 is refused; 11.000 typed with a reason posts the same variance', async () => {
    await inWorld(async (tx, w) => {
      const refused = await refusalOf(tx, () => submitAs(tx, w, body(w, { outputs: [beras(w, 13_000)], hppOverrideReason: HPP_REASON })));
      expect(refused).toMatchObject({ code: PRODUCTION_PRICE_ABOVE_COST, status: 400 });

      const run = await submitAs(tx, w, body(w, { outputs: [beras(w, 11_000)], hppOverrideReason: HPP_REASON }));
      const stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      // The computed HPP stays the cost's; the typed price is the line's.
      expect([stored.hppManualOverride, money(stored.computedHpp)]).toEqual([true, '12000.00']);
      const { lines } = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(lines.variance).toEqual({ debit: 1_000_000, credit: 0 });
      expect(lines.cogs).toBeUndefined();
    });
  });

  it('PRD: bekatul NRV 13 jt on a 12 jt run is refused; NRV within the cost posts no variance', async () => {
    await inWorld(async (tx, w) => {
      const withBran = (nrv: number) => body(w, {
        outputs: [beras(w), { itemId: w.items.bekatul.id, quantity: 1_000, unitPrice: nrv, isByProduct: true }],
      });
      const refused = await refusalOf(tx, () => submitProductionRunInTx(tx, withBran(13_000), w.userId));
      expect(refused).toMatchObject({ code: PRODUCTION_NRV_ABOVE_COST, status: 400 });

      // NRV is never a manual valuation: the fixture user without production.hpp_override posts it.
      const run = (await submitProductionRunInTx(tx, withBran(2_000), w.userId))!;
      const stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.hppManualOverride, stored.hppOverrideReason, money(stored.computedHpp)]).toEqual([false, null, '10000.00']);
      const { lines } = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(lines).toEqual({ inventory: { debit: 12_000_000, credit: 10_000_000 }, conversion: { debit: 0, credit: 2_000_000 } });
    });
  });

  it('a manual valuation needs a reason (400) and production.hpp_override (403) on the user who saves the draft', async () => {
    await inWorld(async (tx, w) => {
      const noReason = await refusalOf(tx, () => submitAs(tx, w, body(w, { hppOverride: 11_000 })));
      expect(noReason).toMatchObject({ code: PRODUCTION_HPP_REASON_REQUIRED, status: 400 });

      const staff = await createCapUser(tx, []);
      const refused = await callRoute(productionRunsRouter, 'post', '/', { body: body(w, { hppOverride: 11_000, hppOverrideReason: HPP_REASON }), ...staff });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN });

      const holder = await createCapUser(tx, ['production.hpp_override']);
      const saved = await callRoute(productionRunsRouter, 'post', '/', { body: body(w, { hppOverride: 11_000, hppOverrideReason: HPP_REASON }), ...holder });
      expect(saved.status).toBe(201);
    });
  });

  it('an approver without production.hpp_override approving a manual run gets 403; a holder approves it', async () => {
    await inWorld(async (tx, w) => {
      const request = await tx.approvalRequest.create({
        data: {
          documentType: 'ProductionRun', status: 'Pending', amount: 2_000, requestedBy: w.userId,
          payload: body(w, { hppOverride: 11_000, hppOverrideReason: HPP_REASON }) as unknown as Prisma.InputJsonValue,
        },
      });
      const approver = await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } });
      const refused = await callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params: { id: request.id }, ...approver });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Pending');

      const holder = await createCapUser(tx, ['approval.decide', 'production.hpp_override'], { perms: { approvals: 'edit' } });
      const approved = await callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params: { id: request.id }, ...holder });
      expect(approved.status).toBe(200);
      const run = await tx.productionRun.findFirstOrThrow({ where: IN_YEAR });
      expect([run.createdById, run.hppManualOverride]).toEqual([w.userId, true]);
    });
  });

  it('an edit that keeps the stored override and value needs no right and keeps the reason; re-costing it needs both', async () => {
    await inWorld(async (tx, w) => {
      const run = await submitAs(tx, w, body(w, { hppOverride: 11_000, hppOverrideReason: HPP_REASON }));
      const staff = await createCapUser(tx, []);
      const holder = await createCapUser(tx, ['production.hpp_override']);

      // Header-only edit by a user without the right: effects kept, reason kept.
      await editProductionRunInTx(tx, run.id, body(w, { hppOverride: 11_000, notes: 'shift 2' }), staff.userId);
      let stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.notes, stored.hppOverrideReason, stored.hppOverridden]).toEqual(['shift 2', HPP_REASON, true]);
      expect(await tx.journalEntry.count({ where: { entryNumber: { startsWith: `JV-${run.runNumber}-R` } } })).toBe(0);

      // Rewriting the reason is a new justification: it needs the right, even on a header-only edit.
      const rewritten = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, body(w, { hppOverride: 11_000, hppOverrideReason: 'koreksi salah input' }), staff.userId));
      expect(rewritten).toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN, status: 403 });
      const short = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, body(w, { hppOverride: 11_000, hppOverrideReason: 'x' }), holder.userId));
      expect(short).toMatchObject({ code: PRODUCTION_HPP_REASON_REQUIRED, status: 400 });
      expect((await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } })).hppOverrideReason).toBe(HPP_REASON);

      // A value edit keeping the override moves the variance: the user without the right is refused.
      await seedWorldStock(tx, w, 'gkp', 100, 5_000);
      const recost = body(w, { hppOverride: 11_000, inputs: [{ itemId: w.items.gkp.id, quantity: 2_100 }] });
      const unreasoned = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, recost, staff.userId));
      expect(unreasoned).toMatchObject({ code: PRODUCTION_HPP_REASON_REQUIRED, status: 400 });
      // The form prefills the stored reason: sent back with it, the user still needs the right.
      const kept = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, { ...recost, hppOverrideReason: HPP_REASON }, staff.userId));
      expect(kept).toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN, status: 403 });

      // A holder re-costs it with a reason: 2.100 kg x 5.000 = 10,5 jt + 2 jt; beras at 11 jt -> variance 1,5 jt.
      const reason = 'Harga pasar turun, input ditambah 100 kg';
      await editProductionRunInTx(tx, run.id, { ...recost, hppOverrideReason: reason }, holder.userId);
      stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.hppManualOverride, stored.hppOverridden, stored.hppOverrideReason]).toEqual([true, true, reason]);
      const { lines } = await journalLinesByRole(tx, w, `JV-${run.runNumber}-R1`);
      expect(lines.variance).toEqual({ debit: 1_500_000, credit: 0 });

      const moved = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, body(w, { hppOverride: 10_000, hppOverrideReason: HPP_REASON, inputs: [{ itemId: w.items.gkp.id, quantity: 2_100 }] }), staff.userId));
      expect(moved).toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN, status: 403 });

      // Dropping the override goes back to the computed HPP with no right and clears the reason.
      await editProductionRunInTx(tx, run.id, body(w, { inputs: [{ itemId: w.items.gkp.id, quantity: 2_100 }] }), staff.userId);
      stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.hppManualOverride, stored.hppOverridden, stored.hppOverrideReason, money(stored.computedHpp)]).toEqual([false, false, null, '12500.00']);
      await assertBalancesMatchAle(tx, w);
    });
  });

  it('a typed-price run stores no override: its header edit needs no right, an override at its HPP is a new one', async () => {
    await inWorld(async (tx, w) => {
      const run = await submitAs(tx, w, body(w, { outputs: [beras(w, 11_000)], hppOverrideReason: HPP_REASON }));
      let stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.hppManualOverride, stored.hppOverridden, money(stored.computedHpp)]).toEqual([true, false, '12000.00']);
      const staff = await createCapUser(tx, []);

      await editProductionRunInTx(tx, run.id, body(w, { outputs: [beras(w, 11_000)], notes: 'shift 3' }), staff.userId);
      stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect([stored.notes, stored.hppOverrideReason]).toEqual(['shift 3', HPP_REASON]);

      // The stored formula HPP sent as an override (as the form once prefilled it) is not the stored valuation.
      const phantom = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, body(w, { outputs: [beras(w, 11_000)], hppOverride: 12_000, hppOverrideReason: HPP_REASON }), staff.userId));
      expect(phantom).toMatchObject({ code: PRODUCTION_HPP_OVERRIDE_FORBIDDEN, status: 403 });
      expect(await tx.journalEntry.count({ where: { entryNumber: { startsWith: `JV-${run.runNumber}-R` } } })).toBe(0);
    });
  });

  it('PRODUCTION_VARIANCE is needed only by a run with a variance', async () => {
    await inWorld(async (tx, w) => {
      await tx.systemAccountMapping.deleteMany({ where: { role: 'PRODUCTION_VARIANCE' } });
      systemAccounts.invalidateCache();
      const refused = await refusalOf(tx, () => submitAs(tx, w, body(w, { hppOverride: 11_000, hppOverrideReason: HPP_REASON })));
      expect(refused).toMatchObject({ code: ACCOUNT_MAPPING_MISSING });

      const run = (await submitProductionRunInTx(tx, body(w), w.userId))!;
      const { lines } = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(lines).toEqual({ inventory: { debit: 12_000_000, credit: 10_000_000 }, conversion: { debit: 0, credit: 2_000_000 } });
    });
  });
});
