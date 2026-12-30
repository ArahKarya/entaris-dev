/**
 * A production run valued by hand below the calculated cost waits for the approver role, also when the poster
 * holds approval.bypass (step 12, rule 17, fixture year 2688): 1.000 kg at a system HPP of 1.200, typed 1.100.
 * Rollback transactions.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import approvalsRouter from '../../routes/approvals';
import draftsRouter from '../../routes/inventory/productionRunDrafts';
import runsRouter from '../../routes/inventory/productionRuns';
import { APPROVAL_ROLE_REQUIRED } from '../../services/approvalAuthority';
import { decideApproval } from '../../services/approvalDecision';
import { HPP_APPROVAL_REQUIRED, HPP_LOWERED_AUDIT_ACTION, HPP_VARIANCE_CHANGED } from '../../services/production/hppApproval';
import { CAPABILITY_KEYS } from '../../constants/modules';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { inRollback } from '../helpers/mcpHarness';
import { createProductionWorld, HPP_REASON, journalLinesByRole, seedWorldStock, worldDate, type ProductionWorld } from '../helpers/productionFixture';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2688;
const TIMEOUT = 180_000;
const EDIT = { perms: { approvals: 'edit', inventory: 'edit', production: 'edit' } } as const;

type Who = { userId: string; role: string };
interface World extends ProductionWorld { tx: Tx; accountant: Who; admin: Who }

/** 10.000 kg in stock at 900, an Accountant with every capability, a super admin, and no HPP rule. */
const inWorld = (fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await tx.approvalRule.deleteMany({ where: { documentType: { in: ['ProductionRun', 'ProductionRunEdit', 'ProductionRunHpp'] } } });
  await tx.role.updateMany({ where: { isSuperAdmin: true }, data: { isActive: false } });
  const base = await createProductionWorld(tx, Y);
  const w: World = { ...base, tx, accountant: await createCapUser(tx, CAPABILITY_KEYS, EDIT), admin: await createCapUser(tx, [], { superAdmin: true }) };
  await seedWorldStock(tx, base, 'gkp', 10_000, 900);
  await fn(w);
  await assertLedgerInvariant(tx, Object.values(w.items).map((i) => i.id), { warehouses: true });
});

const typed = (hppOverride: number | null) => (hppOverride === null ? {} : { hppOverride, hppOverrideReason: HPP_REASON });
const body = (w: World, hpp: number | null, extra: Record<string, unknown> = {}) => ({
  date: worldDate(w), warehouseId: w.warehouseA.id,
  inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 1_000 }],
  costs: [w.standards.konversi], ...typed(hpp), ...extra,
});

async function post(w: World, payload: object, who: Who = w.accountant) {
  const draft = await callRoute(runsRouter, 'post', '/', { ...who, body: payload });
  expect(draft.status, JSON.stringify(draft.body)).toBeLessThan(300);
  return callRoute(draftsRouter, 'post', '/:id/post', { ...who, params: { id: (draft.body.draft ?? draft.body).id } });
}
const edit = (w: World, id: string, payload: object, who: Who = w.accountant) =>
  callRoute(runsRouter, 'put', '/:id', { ...who, params: { id }, body: payload });
const rule = (w: World, requiredRole: string, minAmount = 0) =>
  w.tx.approvalRule.create({ data: { documentType: 'ProductionRunHpp', minAmount, requiredRole, isActive: true } });
const approve = (w: World, requestId: string, who: Who = w.admin) =>
  decideApproval({ requestId, action: 'approve', actorUserId: who.userId, note: 'Dijual grade B, setuju' });
const requestOf = (w: World, id: string) => w.tx.approvalRequest.findUniqueOrThrow({ where: { id } });
const runCount = (w: World) => w.tx.productionRun.count({ where: { date: new Date(worldDate(w)) } });

const LOWERED_JOURNAL = {
  inventory: { debit: 1_100_000, credit: 900_000 }, conversion: { debit: 0, credit: 300_000 }, variance: { debit: 100_000, credit: 0 },
};

d('approval of an HPP below the calculated cost (step 12, rule 17)', () => {
  it('waits for the super admin although the Accountant holds the bypass, then debits the production variance', inWorld(async (w) => {
    const { status, body: sent } = await post(w, body(w, 1_100, { _hpp: { variance: '999999999' } }));
    expect(status, JSON.stringify(sent)).toBe(202);
    expect(await runCount(w)).toBe(0);
    expect(await requestOf(w, sent.request.id)).toMatchObject({ documentType: 'ProductionRun', status: 'Pending', requiredRole: w.admin.role, payload: { _hpp: { variance: '100000.00' } } });

    const other = await createCapUser(w.tx, CAPABILITY_KEYS, EDIT);
    expect(await approve(w, sent.request.id, other)).toMatchObject({ ok: false, code: APPROVAL_ROLE_REQUIRED });
    expect(await approve(w, sent.request.id)).toMatchObject({ ok: true });
    const run = await w.tx.productionRun.findFirstOrThrow({ where: { date: new Date(worldDate(w)) } });
    expect((await journalLinesByRole(w.tx, w, `JV-${run.runNumber}`)).lines).toEqual(LOWERED_JOURNAL);
    expect(await w.tx.auditLog.findFirst({ where: { action: HPP_LOWERED_AUDIT_ACTION, entityId: run.id } }))
      .toMatchObject({ userId: w.admin.userId, newValues: { runNumber: run.runNumber, variance: '100000.00', reason: HPP_REASON } });
  }), TIMEOUT);

  it('posts at once for the super admin, and for anybody when the HPP is the calculated one', inWorld(async (w) => {
    expect((await post(w, body(w, 1_100), w.admin)).status).toBe(201);
    expect((await post(w, body(w, 1_200))).status).toBe(201);
    expect((await post(w, body(w, null))).status).toBe(201);
  }), TIMEOUT);

  it('a price that rounding alone puts below the cost posts at once', inWorld(async (w) => {
    // 900.000 + 300.000 over 999 kg = 1.201,2012 per kg.
    const priced = body(w, null, { outputs: [{ itemId: w.items.beras.id, quantity: 999, unitPrice: 1201.2 }], hppOverrideReason: HPP_REASON });
    expect((await post(w, priced)).status).toBe(201);
    expect((await post(w, { ...priced, outputs: [{ itemId: w.items.beras.id, quantity: 999, unitPrice: 1201.1 }] })).status).toBe(202);
  }), TIMEOUT);

  it('follows the rules: Accountant below 1 million posts at once, above it and without the rule the super admin decides', inWorld(async (w) => {
    const low = await rule(w, w.accountant.role);
    await rule(w, w.admin.role, 1_000_000);
    expect((await post(w, body(w, 1_100))).status).toBe(201);
    const high = await post(w, body(w, 100));
    expect([high.status, high.body.request.requiredRole]).toEqual([202, w.admin.role]);

    await w.tx.approvalRule.update({ where: { id: low.id }, data: { isActive: false } });
    expect((await post(w, body(w, 1_100))).body.request).toMatchObject({ requiredRole: w.admin.role });
    await w.tx.approvalRule.deleteMany({ where: { documentType: 'ProductionRunHpp' } });
    expect((await post(w, body(w, 1_100))).body.request).toMatchObject({ requiredRole: w.admin.role });
  }), TIMEOUT);

  it('a rule for production runs does not decide a lowered HPP', inWorld(async (w) => {
    await w.tx.approvalRule.create({ data: { documentType: 'ProductionRun', minAmount: 0, requiredRole: w.accountant.role, isActive: true } });
    expect((await post(w, body(w, 1_100))).body.request).toMatchObject({ requiredRole: w.admin.role });
  }), TIMEOUT);

  it('a resubmitted run takes the role again by its new variance', inWorld(async (w) => {
    await rule(w, 'Peran Kecil');
    await rule(w, w.admin.role, 1_000_000);
    const row = await w.tx.approvalRequest.create({
      data: { documentType: 'ProductionRun', amount: 1_000, payload: body(w, 1_100) as object, requestedBy: w.accountant.userId, requiredRole: 'Peran Kecil', status: 'NeedsRevision' },
    });
    const resubmit = (payload: object) => callRoute(approvalsRouter, 'put', '/requests/:id/resubmit', { ...w.accountant, params: { id: row.id }, body: { payload } });
    expect(await resubmit(body(w, 100))).toMatchObject({ status: 200, body: { requiredRole: w.admin.role, status: 'Pending', payload: { _hpp: { variance: '1100000.00' } } } });
    await w.tx.approvalRequest.update({ where: { id: row.id }, data: { status: 'NeedsRevision' } });
    expect(await resubmit(body(w, null, { _hpp: { variance: '5' } }))).toMatchObject({ status: 200, body: { requiredRole: null } });
    expect((await requestOf(w, row.id)).payload).not.toHaveProperty('_hpp');
  }), TIMEOUT);

  it('a run queued before the upgrade is approved by the super admin, not by another approver', inWorld(async (w) => {
    const row = await w.tx.approvalRequest.create({
      data: { documentType: 'ProductionRun', amount: 1_000, payload: body(w, 1_100) as object, requestedBy: w.userId, status: 'Pending' },
    });
    const other = await createCapUser(w.tx, CAPABILITY_KEYS, EDIT);
    expect(await approve(w, row.id, other)).toMatchObject({ ok: false, code: HPP_APPROVAL_REQUIRED });
    expect((await requestOf(w, row.id)).status).toBe('Pending');
    expect(await approve(w, row.id)).toMatchObject({ ok: true });
    expect((await requestOf(w, row.id)).status).toBe('Approved');
    expect(await runCount(w)).toBe(1);
  }), TIMEOUT);

  it('is refused at approval when the stock got dearer since, and more would go to the variance', inWorld(async (w) => {
    const { body: sent } = await post(w, body(w, 1_100));
    await seedWorldStock(w.tx, w, 'gkp', 10_000, 1_100);
    expect(await approve(w, sent.request.id)).toMatchObject({ ok: false, code: HPP_VARIANCE_CHANGED });
    expect([(await requestOf(w, sent.request.id)).status, await runCount(w)]).toEqual(['Pending', 0]);
  }), TIMEOUT);

  it('an edit that lowers the HPP waits the same way, and a changed note of a lowered run does not', inWorld(async (w) => {
    const { body: run } = await post(w, body(w, null));
    const queued = await edit(w, run.id, body(w, 1_100, { _hpp: { variance: '999999999' } }));
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.request).toMatchObject({ documentType: 'ProductionRunEdit', requiredRole: w.admin.role, payload: { _hpp: { variance: '100000.00' } } });
    expect(Number((await w.tx.productionRun.findUniqueOrThrow({ where: { id: run.id } })).computedHpp)).toBe(1_200);

    expect(await approve(w, queued.body.request.id)).toMatchObject({ ok: true });
    expect((await journalLinesByRole(w.tx, w, `JV-${run.runNumber}-R1`)).lines).toEqual(LOWERED_JOURNAL);
    expect((await edit(w, run.id, body(w, 1_100, { notes: 'Catatan baru' }))).status).toBe(200);
    expect((await edit(w, run.id, body(w, 1_000))).status).toBe(202);
    expect((await edit(w, run.id, body(w, 1_000), w.admin)).status).toBe(200);
    expect((await edit(w, run.id, body(w, 1_200))).status).toBe(200);
  }), TIMEOUT);
});
