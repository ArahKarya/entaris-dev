/**
 * The split of a stock count difference by the average shrinkage of production (step 12, rules 15 and 25,
 * fixture year 2686), with the cases K1 to K4 to the rupiah, and the approval of a count by somebody
 * without approval.bypass. Rollback transactions.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import fiscalYearsRouter from '../../routes/fiscalYears';
import stockOpnameRouter from '../../routes/stockOpname';
import draftsRouter from '../../routes/stockOpnameDrafts';
import limitsRouter from '../../routes/stockOpnameLimits';
import { decideApproval } from '../../services/approvalDecision';
import { OPNAME_REASON_REQUIRED } from '../../services/inventory/opnameLimit';
import { OPNAME_STOCK_CHANGED } from '../../services/inventory/opnameSubmit';
import { COUNTS_AWAITING_APPROVAL } from '../../services/step12Checks/stockCountChecks';
import { systemAccounts } from '../../services/systemAccounts';
import '../../services/closeCheckPlugins';
import { ensureAdminRole } from '../helpers/adminRole';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { airaAdmin, inRollback } from '../helpers/mcpHarness';
import { assertReportsAgree } from '../helpers/reportFixture';
import { addItem, createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { recordRunMass } from '../helpers/shrinkageFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2686;
const TIMEOUT = 180_000;
const COUNT_DAY = `${Y}-10-15`;
const REASON = 'Karung rusak karena bocor atap';
/** A role without approval.bypass; the routes are called behind their permission gate. */
const STAFF = 'IT_L4_TanpaBypass';

interface World extends SalesFlowWorld { tx: Tx; loss: string; surplus: string; staffId: string }

async function leaf(tx: Tx, role: 'INVENTORY_LOSS' | 'INVENTORY_VARIANCE'): Promise<string> {
  const account = await tx.account.create({
    data: { name: `IT-L4 ${role}`, accountNumber: `IT-L4-${role}-${Date.now().toString(36)}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
  });
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId: account.id } });
  return account.id;
}

/** `stock` of the item at `cost` in warehouse A. */
const inWorld = (stock: number, cost: number, fn: (w: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await ensureAdminRole(tx);
  const base = await createSalesFlowWorld(tx, Y);
  const staff = await tx.user.create({
    data: { username: `it-l4-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, fullName: 'Staf Gudang L4', email: `l4-${Date.now()}@example.test`, passwordHash: 'x', role: STAFF, isActive: true },
  });
  const w = { ...base, tx, loss: await leaf(tx, 'INVENTORY_LOSS'), surplus: await leaf(tx, 'INVENTORY_VARIANCE'), staffId: staff.id };
  systemAccounts.invalidateCache();
  await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: stock, avg: cost, day: `${Y}-10-01` });
  await fn(w);
  await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
  await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
});

/** Three runs of the item: 100.000 kg in, 92.000 out, 2.000 by-product: 6%. */
async function sixPercent(w: World): Promise<void> {
  const by = await addItem(w.tx, 'SEKAM', w.accounts.inventory.id);
  for (const [day, inputKg, mainKg, byProductKg] of [['02-10', 50_000, 46_000, 1_000], ['05-10', 30_000, 27_600, 600], ['08-10', 20_000, 18_400, 400]] as const) {
    await recordRunMass(w.tx, w.userId, w.fyId, { day: `${Y}-${day}`, inputItemId: w.item.id, mainItemId: by.id, byProductItemId: by.id, inputKg, mainKg, byProductKg });
  }
}

type Who = { userId: string; role?: string };
const count = (w: World, actualStock: number, system: number, extra: Record<string, unknown> = {}, who: Who = w, date = COUNT_DAY) =>
  callRoute(stockOpnameRouter, 'post', '/', {
    userId: who.userId, role: who.role,
    body: { date, warehouseId: w.warehouseA.id, items: [{ itemId: w.item.id, actualStock, expectedSystemStock: system, ...extra }] },
  });
const staff = (w: World): Who => ({ userId: w.staffId, role: STAFF });

/** Debit minus credit of the journal of a count, per account. */
async function journal(w: World, opnameNumber: string): Promise<Record<'inventory' | 'hpp' | 'loss' | 'surplus', number>> {
  const lines = await w.tx.journalItem.findMany({ where: { journalEntry: { entryNumber: `JV-${opnameNumber}`, status: 'Submitted' } } });
  const net = (id: string) => lines.filter((l) => l.accountId === id).reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0);
  return { inventory: net(w.accounts.inventory.id), hpp: net(w.accounts.cogs.id), loss: net(w.loss), surplus: net(w.surplus) };
}
const movementsOf = (w: World) => w.tx.stockMovement.findMany({ where: { itemId: w.item.id, referenceType: 'StockOpname', isCancelled: false } });

d('split of a stock count difference (step 12, rules 15 and 25)', () => {
  it('K1: a shortage within the limit is cost of goods sold, and the figures stay on the line', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const { status, body } = await count(w, 9_500, 10_000);
    expect(status, JSON.stringify(body)).toBe(201);
    expect(await journal(w, body.opnameNumber)).toEqual({ inventory: -250_000, hpp: 250_000, loss: 0, surplus: 0 });
    const [line] = body.items;
    expect([line.normalRatePct, line.rateBasis, line.rateRunCount, line.limitQty, line.normalQty, line.aboveQty, line.normalValue, line.aboveValue].map(String))
      .toEqual(['6', 'ITEM', '3', '600', '-500', '0', '-250000', '0']);
    expect((await movementsOf(w))[0].offsetAccountId).toBe(w.accounts.cogs.id);
  }), TIMEOUT);

  it('K2: the shortage above the limit goes to the loss account, and needs a reason before anything is posted', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    for (const reason of [undefined, 'hilang', '         x         ']) {
      const refused = await count(w, 9_100, 10_000, { reason: reason?.trim() });
      expect([refused.status, refused.body.code]).toEqual([400, OPNAME_REASON_REQUIRED]);
      expect(refused.body.items).toEqual([expect.objectContaining({ itemId: w.item.id, limitQty: '600', aboveQty: '-300', ratePct: '6' })]);
    }
    expect(await movementsOf(w)).toHaveLength(0);
    const { status, body } = await count(w, 9_100, 10_000, { reason: REASON });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(await journal(w, body.opnameNumber)).toEqual({ inventory: -450_000, hpp: 300_000, loss: 150_000, surplus: 0 });
    expect(body.items[0].reason).toBe(REASON);
    expect(await movementsOf(w)).toHaveLength(1);
  }), TIMEOUT);

  it('K3: a surplus lowers cost of goods sold up to the limit, the rest is inventory variance', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const { status, body } = await count(w, 10_800, 10_000, { reason: 'Penerimaan belum dicatat' });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(await journal(w, body.opnameNumber)).toEqual({ inventory: 400_000, hpp: -300_000, loss: 0, surplus: -100_000 });
  }), TIMEOUT);

  it('K4: without production history the whole shortage is a loss', inWorld(100, 2_000, async (w) => {
    const { status, body } = await count(w, 98, 100, { reason: REASON });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(await journal(w, body.opnameNumber)).toEqual({ inventory: -4_000, hpp: 0, loss: 4_000, surplus: 0 });
    expect([body.items[0].rateBasis, body.items[0].rateRunCount]).toEqual(['NONE', 0]);
  }), TIMEOUT);

  it('a second count in the month gets what is left of the limit; in the next month the limit is new', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    await count(w, 9_600, 10_000);
    // 6% of 9.600 is 576, of which 400 are taken.
    const second = await count(w, 9_300, 9_600, { reason: REASON }, w, `${Y}-10-20`);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(await journal(w, second.body.opnameNumber)).toEqual({ inventory: -150_000, hpp: 88_000, loss: 62_000, surplus: 0 });
    const next = await count(w, 9_000, 9_300, {}, w, `${Y}-11-02`);
    expect(next.status, JSON.stringify(next.body)).toBe(201);
    expect(next.body.items[0].limitQty.toString()).toBe('558');
  }), TIMEOUT);

  it('a cancelled count gives every account back, and its part of the limit', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const first = await count(w, 9_100, 10_000, { reason: REASON });
    const cancelled = await callRoute(stockOpnameRouter, 'put', '/:id/cancel', { userId: w.userId, params: { id: first.body.id } });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(await journal(w, first.body.opnameNumber)).toEqual({ inventory: 0, hpp: 0, loss: 0, surplus: 0 });
    const balances = await w.tx.account.findMany({ where: { id: { in: [w.accounts.cogs.id, w.loss, w.surplus] } }, select: { balance: true } });
    expect(balances.map((a) => Number(a.balance))).toEqual([0, 0, 0]);
    const again = await count(w, 9_400, 10_000);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(await journal(w, again.body.opnameNumber)).toMatchObject({ hpp: 300_000, loss: 0 });
  }), TIMEOUT);

  it('the limit of the form is the one that is posted, and warehouses without a count are listed', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const read = (path: string, query = {}) => callRoute(limitsRouter, 'get', path, { userId: w.userId, query });
    const limits = await read('/shrinkage', { warehouseId: w.warehouseA.id, date: COUNT_DAY });
    expect(limits.body.items.find((i: { itemId: string }) => i.itemId === w.item.id))
      .toEqual({ itemId: w.item.id, ratePct: 6, basis: 'ITEM', runCount: 3, takenQty: 0, limitQty: 600 });
    const stateOf = async () => (await read('/by-warehouse')).body.data.find((x: { warehouseId: string }) => x.warehouseId === w.warehouseA.id);
    expect(await stateOf()).toMatchObject({ itemsNeverCounted: 1, lastCount: null });
    const { body } = await count(w, 9_900, 10_000);
    expect(await stateOf()).toMatchObject({ itemsNeverCounted: 0, lastCount: { opnameNumber: body.opnameNumber } });
  }), TIMEOUT);
});

d('approval of a stock count (step 12, rule 25)', () => {
  it('without approval.bypass the count waits; approving it posts it under who counted', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    expect((await count(w, 9_100, 10_000, {}, staff(w))).body.code).toBe(OPNAME_REASON_REQUIRED);
    const { status, body } = await count(w, 9_100, 10_000, { reason: REASON }, staff(w));
    expect(status, JSON.stringify(body)).toBe(202);
    expect(body).toMatchObject({ pendingApproval: true, request: { documentType: 'StockOpname', status: 'Pending' } });
    expect(Number(body.request.amount)).toBe(450_000);
    expect(body.request.payload._preview.lines).toEqual([expect.objectContaining({ difference: '-900', limitQty: '600', aboveQty: '-300', reason: REASON })]);
    expect(await movementsOf(w)).toHaveLength(0);

    const decided = await decideApproval({ requestId: body.request.id, action: 'approve', actorUserId: w.userId });
    expect(decided, JSON.stringify(decided)).toMatchObject({ ok: true });
    const posted = await w.tx.stockOpname.findUniqueOrThrow({ where: { opnameNumber: decided.docNumber! } });
    expect(posted.createdById).toBe(w.staffId);
    expect(await journal(w, posted.opnameNumber)).toEqual({ inventory: -450_000, hpp: 300_000, loss: 150_000, surplus: 0 });
  }), TIMEOUT);

  it('a count that waits is named by the year-end close checks; one from a draft only as the draft', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const admin = await airaAdmin(w.tx, 'direct');
    const open = async () => {
      const { body } = await callRoute(fiscalYearsRouter, 'get', '/:id/close-checklist', { ...admin, params: { id: w.fyId } });
      const itemsOf = (id: string) => body.checks.find((c: { id: string }) => c.id === id).items;
      return { waiting: itemsOf(COUNTS_AWAITING_APPROVAL), drafts: itemsOf('drafts-other').filter((i: { kind: string }) => i.kind === 'StockOpnameDraft') };
    };
    const queued = await count(w, 9_100, 10_000, { reason: REASON }, staff(w), `${Y}-12-31`);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(await open()).toEqual({
      waiting: [{ key: `ApprovalRequest:${queued.body.request.id}`, kind: 'ApprovalRequest', label: queued.body.request.documentNumber, date: `${Y}-12-31`, amount: '450000.00' }], drafts: [],
    });
    expect(await decideApproval({ requestId: queued.body.request.id, action: 'reject', actorUserId: w.userId, note: 'Hitung ulang' })).toMatchObject({ ok: true });
    const draft = await callRoute(draftsRouter, 'post', '/', { ...staff(w), body: { date: `${Y}-12-31`, warehouseId: w.warehouseA.id, items: [{ itemId: w.item.id, actualStock: 9_500, expectedSystemStock: 10_000 }] } });
    expect((await callRoute(draftsRouter, 'post', '/:id/post', { ...staff(w), params: { id: draft.body.id }, body: { versi: 1 } })).status).toBe(202);
    expect(await open()).toMatchObject({ waiting: [], drafts: [{ label: draft.body.draftNumber }] });
  }), TIMEOUT);

  it('a stock that moved before the approval refuses it, and the request keeps waiting', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const { body } = await count(w, 9_500, 10_000, {}, staff(w));
    await receiveStock(w.tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 500, day: `${Y}-10-10` });
    const decided = await decideApproval({ requestId: body.request.id, action: 'approve', actorUserId: w.userId });
    expect(decided).toMatchObject({ ok: false, code: OPNAME_STOCK_CHANGED });
    expect((await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: body.request.id } })).status).toBe('Pending');
    expect(await movementsOf(w)).toHaveLength(0);
  }), TIMEOUT);

  it('a draft shows why the approval of its version was refused', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const draft = await callRoute(draftsRouter, 'post', '/', { ...staff(w), body: { date: COUNT_DAY, warehouseId: w.warehouseA.id, items: [{ itemId: w.item.id, actualStock: 9_500, expectedSystemStock: 10_000 }] } });
    const queued = await callRoute(draftsRouter, 'post', '/:id/post', { ...staff(w), params: { id: draft.body.id }, body: { versi: 1 } });
    await receiveStock(w.tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 500, day: `${Y}-10-10` });
    const decided = await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: w.userId });
    expect(decided).toMatchObject({ ok: false, error: expect.stringContaining('10000 menjadi 10100') });
    expect(await w.tx.stockOpnameDraft.findUniqueOrThrow({ where: { id: draft.body.id } })).toMatchObject({ status: 'Draft', version: 1, lastError: decided.error });
  }), TIMEOUT);

  it('a draft stays open while its version waits; a newer version takes its place and is the one posted', inWorld(10_000, 500, async (w) => {
    await sixPercent(w);
    const draftCall = (method: 'post' | 'patch' | 'get', path: string, id: string | null, body?: unknown) =>
      callRoute(draftsRouter, method, path, { ...staff(w), params: id ? { id } : {}, body });
    const line = { itemId: w.item.id, actualStock: 9_100, expectedSystemStock: 10_000, reason: REASON };
    const draft = (await draftCall('post', '/', null, { date: COUNT_DAY, warehouseId: w.warehouseA.id, items: [line] })).body;
    expect(draft.items[0]).toMatchObject({ limitQty: 600, aboveQty: -300, reason: REASON });
    const first = await draftCall('post', '/:id/post', draft.id, { versi: draft.versi });
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    expect((await draftCall('post', '/:id/post', draft.id, { versi: draft.versi })).status).toBe(409);
    expect((await draftCall('get', '/:id', draft.id)).body).toMatchObject({ status: 'Draft', pengajuan: { id: first.body.request.id, status: 'Pending', versi: draft.versi } });

    const changed = (await draftCall('patch', '/:id', draft.id, { versi: draft.versi, items: [{ ...line, actualStock: 9_000, reason: undefined }] })).body;
    expect(changed.items[0].reason).toBe(REASON);
    expect(await decideApproval({ requestId: first.body.request.id, action: 'approve', actorUserId: w.userId })).toMatchObject({ ok: false });
    const second = await draftCall('post', '/:id/post', draft.id, { versi: changed.versi });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
    expect((await w.tx.approvalRequest.findUniqueOrThrow({ where: { id: first.body.request.id } })).status).toBe('Withdrawn');
    const decided = await decideApproval({ requestId: second.body.request.id, action: 'approve', actorUserId: w.userId });
    expect(decided, JSON.stringify(decided)).toMatchObject({ ok: true });
    expect(await journal(w, decided.docNumber!)).toEqual({ inventory: -500_000, hpp: 300_000, loss: 200_000, surplus: 0 });
    expect((await w.tx.stockOpnameDraft.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('Posted');
  }), TIMEOUT);
});
