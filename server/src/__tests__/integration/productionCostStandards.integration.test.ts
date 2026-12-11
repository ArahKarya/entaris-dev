/**
 * E6-R6 (PR-6.10b): conversion cost rates are locked to the master standards. A line with
 * standardId is costed at that active standard's rate, side and basis whatever the client sent; a
 * standard that is inactive, of another warehouse or of an item outside the run is refused (400); a
 * line without a standard needs production.cost_adhoc (403), checked on the user who posts, queues
 * or approves, and every posting that used it leaves an audit row. An edit keeps the stored rate of
 * a cost line it sends back unchanged. The queue paths (draft post, resubmit) check the per-kg basis
 * of the standard, not the one sent. Creating or changing a standard needs production.cost_adhoc too.
 * Fixture year 2120, everything in a rollback transaction on fixtures made here.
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
import productionRunDraftsRouter from '../../routes/inventory/productionRunDrafts';
import approvalsRouter from '../../routes/approvals';
import productionCostStandardsRouter from '../../routes/inventory/productionCostStandards';
import { systemAccounts } from '../../services/systemAccounts';
import { submitProductionRunInTx, type SubmitProductionRunInput } from '../../services/productionRunSubmit';
import { editProductionRunInTx } from '../../services/productionRunEdit';
import {
  PRODUCTION_COST_ADHOC_FORBIDDEN,
  PRODUCTION_COST_STANDARD_INVALID,
} from '../../services/production/productionCostContext';
import { PRODUCTION_COST_ADHOC_AUDIT_ACTION } from '../../services/production/productionPosting';
import {
  createProductionWorld,
  createCostStandard,
  seedWorldStock,
  worldDate,
  journalLinesByRole,
  assertBalancesMatchAle,
  type ProductionWorld,
} from '../helpers/productionFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2120;
/** Production runs dated in the fixture year. */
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

async function inWorld(fn: (tx: Tx, world: ProductionWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const world = await createProductionWorld(tx, YEAR);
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
  const name = `pcs_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    return e as Error & { code?: string; status?: number };
  }
  throw new Error('expected a refusal');
}

type CostLine = NonNullable<SubmitProductionRunInput['costs']>[number];

/** GKP 10.000 kg -> beras 6.000 kg at warehouse A, with `costs`. */
function body(w: ProductionWorld, costs: CostLine[], over: Partial<SubmitProductionRunInput> = {}): SubmitProductionRunInput {
  return {
    date: worldDate(w),
    warehouseId: w.warehouseA.id,
    inputs: [{ itemId: w.items.gkp.id, quantity: 10_000 }],
    outputs: [{ itemId: w.items.beras.id, quantity: 6_000 }],
    costs,
    ...over,
  };
}

const adhoc: CostLine = { description: 'Sewa genset', costSide: 'InputSide', basis: 'Fixed', rate: 250_000 };

/** A 'Listrik' standard, 300 per kg of input, of warehouse A. */
const listrik = (tx: Tx, w: ProductionWorld, over: { isActive?: boolean; warehouseId?: string | null; itemId?: string | null } = {}) =>
  createCostStandard(tx, { name: 'Listrik', basis: 'InputQty', rate: 300, warehouseId: w.warehouseA.id, ...over });

const runCosts = (tx: Tx, runId: string) =>
  tx.productionRunCost.findMany({ where: { productionRunId: runId }, orderBy: { description: 'asc' } }).then((rows) => rows.map((c) => ({
    description: c.description,
    standardId: c.standardId,
    costSide: c.costSide,
    basis: c.basis,
    rate: Number(c.rate),
    qtyBasis: Number(c.qtyBasis),
    totalAmount: Number(c.totalAmount),
  })));

const adhocAudits = (tx: Tx, runId: string) =>
  tx.auditLog.findMany({ where: { action: PRODUCTION_COST_ADHOC_AUDIT_ACTION, entityType: 'ProductionRun', entityId: runId } });

d('production conversion rates from the cost standards (E6-R6)', () => {
  it('standard 300/kg, payload 500 with standardId, 10.000 kg: posted at 300/kg, total 3.000.000', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      const std = await listrik(tx, w);
      // The client's rate, side and basis are ignored for a line that names a standard.
      const run = (await submitProductionRunInTx(tx, body(w, [{ ...std, rate: 500, basis: 'Fixed', costSide: 'OutputSide' }]), w.userId))!;

      expect(await runCosts(tx, run.id)).toEqual([{
        description: 'Listrik', standardId: std.standardId, costSide: 'InputSide', basis: 'InputQty',
        rate: 300, qtyBasis: 10_000, totalAmount: 3_000_000,
      }]);
      const stored = await tx.productionRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(Number(stored.totalCostInputSide)).toBe(3_000_000);
      expect(Number(stored.totalCostOutputSide)).toBe(0);
      // 60.000.000 of paddy + 3.000.000 conversion over 6.000 kg of rice.
      expect(Number(stored.computedHpp)).toBe(10_500);
      const jv = await journalLinesByRole(tx, w, `JV-${run.runNumber}`);
      expect(jv.lines.conversion).toEqual({ debit: 0, credit: 3_000_000 });
      expect(jv.lines.inventory).toEqual({ debit: 63_000_000, credit: 60_000_000 });
      expect(await adhocAudits(tx, run.id)).toHaveLength(0);
      await assertBalancesMatchAle(tx, w);
    });
  });

  it('an inactive standard, one of another warehouse, or one of an item outside the run is refused (400)', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      const cases = [
        await listrik(tx, w, { isActive: false }),
        await listrik(tx, w, { warehouseId: w.warehouseB.id }),
        await listrik(tx, w, { itemId: w.items.gkg.id }),
        { standardId: '00000000-0000-4000-8000-000000000000', description: 'Hilang', costSide: 'InputSide' as const, basis: 'InputQty' as const, rate: 300 },
      ];
      for (const line of cases) {
        const e = await refusalOf(tx, () => submitProductionRunInTx(tx, body(w, [line]), w.userId));
        expect(e.code, line.description).toBe(PRODUCTION_COST_STANDARD_INVALID);
        expect(e.status).toBe(400);
      }
      expect(await tx.productionRun.count({ where: IN_YEAR })).toBe(0);
      const gkp = await tx.inventoryItem.findUniqueOrThrow({ where: { id: w.items.gkp.id } });
      expect(gkp.currentStock.toFixed(3)).toBe('10000.000');

      // Scoped to an item the run consumes, and to the run's warehouse: accepted.
      const scoped = await listrik(tx, w, { itemId: w.items.gkp.id });
      const run = (await submitProductionRunInTx(tx, body(w, [scoped]), w.userId))!;
      expect((await runCosts(tx, run.id))[0]).toMatchObject({ rate: 300, totalAmount: 3_000_000 });
    });
  });

  it('an ad-hoc line without production.cost_adhoc is refused (403) when the draft is saved; with it, it posts and is audited', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      const staff = await createCapUser(tx, []);
      const refused = await callRoute(productionRunsRouter, 'post', '/', { body: body(w, [adhoc]), ...staff });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: PRODUCTION_COST_ADHOC_FORBIDDEN });
      expect(await tx.productionRunDraft.count({ where: { createdById: staff.userId } })).toBe(0);

      const holder = await createCapUser(tx, ['production.cost_adhoc', 'approval.bypass']);
      const saved = await callRoute(productionRunsRouter, 'post', '/', { body: body(w, [adhoc]), ...holder });
      expect(saved.status).toBe(201);
      const posted = await callRoute(productionRunDraftsRouter, 'post', '/:id/post', { params: { id: saved.body.draft.id }, ...holder });
      expect(posted.status).toBe(201);

      expect(await runCosts(tx, posted.body.id)).toEqual([{
        description: 'Sewa genset', standardId: null, costSide: 'InputSide', basis: 'Fixed',
        rate: 250_000, qtyBasis: 1, totalAmount: 250_000,
      }]);
      const audits = await adhocAudits(tx, posted.body.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.userId).toBe(holder.userId);
      expect(audits[0]!.newValues).toMatchObject({ lines: [{ description: 'Sewa genset', basis: 'Fixed', rate: 250_000 }] });
    });
  });

  it('a draft posted directly is checked against the poster, not its creator', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      const holder = await createCapUser(tx, ['production.cost_adhoc', 'approval.bypass']);
      const saved = await callRoute(productionRunsRouter, 'post', '/', { body: body(w, [adhoc]), ...holder });
      expect(saved.status).toBe(201);

      const admin = await createCapUser(tx, ['approval.bypass']);
      const posted = await callRoute(productionRunDraftsRouter, 'post', '/:id/post', { params: { id: saved.body.draft.id }, ...admin });
      expect(posted.status).toBe(403);
      expect(posted.body).toMatchObject({ code: PRODUCTION_COST_ADHOC_FORBIDDEN });
      const draft = await tx.productionRunDraft.findUniqueOrThrow({ where: { id: saved.body.draft.id } });
      expect(draft.status).toBe('Draft');
    });
  });

  it('an approver without production.cost_adhoc approving an ad-hoc run gets 403, though its creator is Admin', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      const request = await tx.approvalRequest.create({
        data: { documentType: 'ProductionRun', status: 'Pending', amount: 10_000, payload: body(w, [adhoc]) as unknown as Prisma.InputJsonValue, requestedBy: w.userId },
      });

      const approver = await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } });
      const refused = await callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params: { id: request.id }, ...approver });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: PRODUCTION_COST_ADHOC_FORBIDDEN });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Pending');
      expect(await tx.productionRun.count({ where: IN_YEAR })).toBe(0);

      const holder = await createCapUser(tx, ['approval.decide', 'production.cost_adhoc'], { perms: { approvals: 'edit' } });
      const approved = await callRoute(approvalsRouter, 'post', '/requests/:id/approve', { params: { id: request.id }, ...holder });
      expect(approved.status).toBe(200);
      const run = await tx.productionRun.findFirstOrThrow({ where: IN_YEAR });
      expect(run.createdById).toBe(w.userId);
      const audits = await adhocAudits(tx, run.id);
      expect(audits.map((a) => a.userId)).toEqual([holder.userId]);
    });
  });

  it('an edit keeps the stored rate of an unchanged line; a changed line takes the standard rate', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 12_000, 6_000);
      const std = await listrik(tx, w);
      const holder = await createCapUser(tx, ['production.cost_adhoc']);
      const run = (await submitProductionRunInTx(tx, body(w, [std, adhoc]), w.userId, { actingUserId: holder.userId }))!;

      // The standard moves to 400 and is switched off; the ad-hoc line stays as it was.
      await tx.productionCostStandard.update({ where: { id: std.standardId }, data: { defaultRate: 400, isActive: false } });
      const staff = await createCapUser(tx, []);
      await editProductionRunInTx(tx, run.id, body(w, [std, adhoc], {
        inputs: [{ itemId: w.items.gkp.id, quantity: 11_000 }],
      }), staff.userId);
      expect(await runCosts(tx, run.id)).toEqual([
        { description: 'Listrik', standardId: std.standardId, costSide: 'InputSide', basis: 'InputQty', rate: 300, qtyBasis: 11_000, totalAmount: 3_300_000 },
        { description: 'Sewa genset', standardId: null, costSide: 'InputSide', basis: 'Fixed', rate: 250_000, qtyBasis: 1, totalAmount: 250_000 },
      ]);
      expect(await adhocAudits(tx, run.id)).toHaveLength(1);

      // A changed rate on the switched-off standard is no longer the stored line: refused.
      const inactive = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, body(w, [{ ...std, rate: 400 }, adhoc]), staff.userId));
      expect(inactive.code).toBe(PRODUCTION_COST_STANDARD_INVALID);
      // A changed ad-hoc line needs the right again.
      const changed = await refusalOf(tx, () => editProductionRunInTx(tx, run.id, body(w, [std, { ...adhoc, rate: 300_000 }]), staff.userId));
      expect(changed.code).toBe(PRODUCTION_COST_ADHOC_FORBIDDEN);
      expect(changed.status).toBe(403);

      // Active again at 400: a line sent with another rate is costed at the standard's.
      await tx.productionCostStandard.update({ where: { id: std.standardId }, data: { isActive: true } });
      await editProductionRunInTx(tx, run.id, body(w, [{ ...std, rate: 999 }]), staff.userId);
      expect(await runCosts(tx, run.id)).toEqual([
        { description: 'Listrik', standardId: std.standardId, costSide: 'InputSide', basis: 'InputQty', rate: 400, qtyBasis: 10_000, totalAmount: 4_000_000 },
      ]);
      await assertBalancesMatchAle(tx, w);
    });
  });

  it('an edit request and a resubmit with an ad-hoc line are refused (403) for a sender without the right', async () => {
    await inWorld(async (tx, w) => {
      await seedWorldStock(tx, w, 'gkp', 10_000, 6_000);
      const std = await listrik(tx, w);
      const run = (await submitProductionRunInTx(tx, body(w, [std]), w.userId))!;
      const staff = await createCapUser(tx, []);

      const edit = await callRoute(productionRunsRouter, 'put', '/:id', { params: { id: run.id }, body: body(w, [std, adhoc]), ...staff });
      expect(edit.status).toBe(403);
      expect(edit.body).toMatchObject({ code: PRODUCTION_COST_ADHOC_FORBIDDEN });
      expect(await tx.approvalRequest.count({ where: { documentType: 'ProductionRunEdit', documentId: run.id } })).toBe(0);
      // The stored standard line alone queues.
      const queued = await callRoute(productionRunsRouter, 'put', '/:id', { params: { id: run.id }, body: body(w, [std]), ...staff });
      expect(queued.status).toBe(202);

      const approver = await createCapUser(tx, ['approval.decide']);
      const request = await tx.approvalRequest.create({
        data: {
          documentType: 'ProductionRun', status: 'NeedsRevision', amount: 1, payload: { old: true },
          requestedBy: staff.userId, rejectedBy: approver.userId, decidedAt: new Date(),
        },
      });
      const resubmitted = await callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', {
        params: { id: request.id }, body: { payload: body(w, [adhoc]) }, ...staff,
      });
      expect(resubmitted.status).toBe(403);
      expect(resubmitted.body).toMatchObject({ code: PRODUCTION_COST_ADHOC_FORBIDDEN });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('NeedsRevision');
    });
  });

  it('the queue checks the per-kg basis of the standard, not the one sent (draft post and resubmit)', async () => {
    await inWorld(async (tx, w) => {
      // Karung only on the input side: a per-kg input cost has no basis there.
      const sack = (line: CostLine) => body(w, [line], { inputs: [{ itemId: w.items.karung.id, quantity: 100 }] });
      const perKg = await listrik(tx, w);
      const fixed = await createCostStandard(tx, { name: 'Genset', basis: 'Fixed', rate: 250_000, warehouseId: w.warehouseA.id });
      const staff = await createCapUser(tx, []);
      const approver = await createCapUser(tx, ['approval.decide']);
      const postDraft = async (line: CostLine) => {
        const saved = await callRoute(productionRunsRouter, 'post', '/', { body: sack(line), ...staff });
        expect(saved.status).toBe(201);
        return callRoute(productionRunDraftsRouter, 'post', '/:id/post', { params: { id: saved.body.draft.id }, ...staff });
      };
      const resubmit = async (line: CostLine) => {
        const request = await tx.approvalRequest.create({
          data: {
            documentType: 'ProductionRun', status: 'NeedsRevision', amount: 1, payload: { old: true },
            requestedBy: staff.userId, rejectedBy: approver.userId, decidedAt: new Date(),
          },
        });
        return callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', { params: { id: request.id }, body: { payload: sack(line) }, ...staff });
      };

      // A per-kg standard sent as Fixed: the approval would cost it per kg, so the queue refuses it.
      for (const send of [postDraft, resubmit]) {
        const refused = await send({ ...perKg, basis: 'Fixed' });
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ code: 'PRODUCTION_BASIS_NO_MASS' });
      }
      expect(await tx.approvalRequest.count({ where: { requestedBy: staff.userId, status: 'Pending' } })).toBe(0);

      // A Fixed standard sent as per kg: the approval costs it as Fixed, so the queue takes it.
      expect((await postDraft({ ...fixed, basis: 'InputQty' })).status).toBe(202);
      expect((await resubmit({ ...fixed, basis: 'InputQty' })).status).toBe(200);
      expect(await tx.approvalRequest.count({ where: { requestedBy: staff.userId, status: 'Pending' } })).toBe(2);
    });
  });

  it('creating or re-rating a standard needs production.cost_adhoc (403 without it)', async () => {
    await inWorld(async (tx, w) => {
      const std = await listrik(tx, w);
      const staff = await createCapUser(tx, []);
      const sewa = { name: 'Sewa genset', costSide: 'InputSide', basis: 'Fixed', defaultRate: 50_000_000 };

      const created = await callRoute(productionCostStandardsRouter, 'post', '/', { body: sewa, ...staff });
      expect(created.status).toBe(403);
      const rerated = await callRoute(productionCostStandardsRouter, 'put', '/:id', { params: { id: std.standardId }, body: { defaultRate: 3_000 }, ...staff });
      expect(rerated.status).toBe(403);
      expect(await tx.productionCostStandard.count({ where: { name: 'Sewa genset' } })).toBe(0);
      expect(Number((await tx.productionCostStandard.findUniqueOrThrow({ where: { id: std.standardId } })).defaultRate)).toBe(300);

      const holder = await createCapUser(tx, ['production.cost_adhoc']);
      expect((await callRoute(productionCostStandardsRouter, 'post', '/', { body: sewa, ...holder })).status).toBe(201);
      expect((await callRoute(productionCostStandardsRouter, 'put', '/:id', { params: { id: std.standardId }, body: { defaultRate: 400 }, ...holder })).status).toBe(200);
      expect(Number((await tx.productionCostStandard.findUniqueOrThrow({ where: { id: std.standardId } })).defaultRate)).toBe(400);
    });
  });
});
