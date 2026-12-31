/**
 * Stock counts of consigned goods, one Customer at a time (step 12, rule 22, fixture year 2691): what a count
 * of Customer X touches, its journal, its reasons, its drafts and its approval. Rollback transactions.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import stockOpnameRouter from '../../routes/stockOpname';
import draftsRouter from '../../routes/stockOpnameDrafts';
import limitsRouter from '../../routes/stockOpnameLimits';
import { decideApproval } from '../../services/approvalDecision';
import { CONSIGNMENT_OWNER_INVALID } from '../../services/consignmentVariant';
import { ITEM_CONSIGNED } from '../../services/inventory/consignmentGuard';
import { OPNAME_DRAFT_EXISTS } from '../../services/inventory/opnameDraft';
import { OPNAME_REASON_REQUIRED } from '../../services/inventory/opnameLimit';
import { systemAccounts } from '../../services/systemAccounts';
import {
  inConsignmentWorld, journalOf, receiveConsigned, receiveOwn, runToll, variantOf, type ConsignmentWorld,
} from '../helpers/consignmentWorld';
import { recordRunMass } from '../helpers/shrinkageFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const TIMEOUT = 180_000;
const REASON = 'tercecer saat bongkar';
const inWorld = (fn: (w: ConsignmentWorld) => Promise<void>) => () => inConsignmentWorld(state, 2691, fn);

async function mapLeaf(w: ConsignmentWorld, role: 'INVENTORY_LOSS' | 'INVENTORY_VARIANCE'): Promise<string> {
  const account = await w.tx.account.create({
    data: { name: `IT-KS ${role}`, accountNumber: `IT-KS-${role}-${Date.now().toString(36)}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
  });
  await w.tx.systemAccountMapping.deleteMany({ where: { role } });
  await w.tx.systemAccountMapping.create({ data: { role, accountId: account.id } });
  systemAccounts.invalidateCache();
  return account.id;
}

interface Line { itemId: string; actualStock: number; expectedSystemStock: number; reason?: string }
const bodyOf = (w: ConsignmentWorld, items: Line[], ownerPartyId?: string | null) =>
  ({ date: w.day('03-15'), warehouseId: w.warehouseA.id, items, ...(ownerPartyId !== undefined && { ownerPartyId }) });
const count = (w: ConsignmentWorld, items: Line[], ownerPartyId?: string | null, role?: string, userId = w.userId) =>
  callRoute(stockOpnameRouter, 'post', '/', { userId, role, body: bodyOf(w, items, ownerPartyId) });
const draft = (w: ConsignmentWorld, items: Line[], ownerPartyId?: string | null) =>
  callRoute(draftsRouter, 'post', '/', { userId: w.userId, body: bodyOf(w, items, ownerPartyId) });

const stockOf = async (w: ConsignmentWorld, itemId: string) => Number((await w.tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId } })).currentStock);

/** 4.000 kg paddy of Customer X, 2.000 of B and 1.000 of our own. */
async function threeOwners(w: ConsignmentWorld) {
  await receiveConsigned(w, { qty: 4_000 });
  await receiveConsigned(w, { qty: 2_000, owner: w.customerB });
  await receiveOwn(w, w.item, 1_000, 6_000);
  return { x: await variantOf(w, w.item), b: await variantOf(w, w.item, w.customerB) };
}

d('stock count of consigned goods (step 12, rule 22)', () => {
  it('count of Customer X changes only X; raw goods post no journal and need no mapped account', inWorld(async (w) => {
    const { x, b } = await threeOwners(w);
    await w.tx.systemAccountMapping.deleteMany({ where: { role: { in: ['INVENTORY_LOSS', 'INVENTORY_VARIANCE'] } } });
    systemAccounts.invalidateCache();
    const { status, body } = await count(w, [{ itemId: x.id, actualStock: 3_950, expectedSystemStock: 4_000, reason: REASON }], w.customer.id);
    expect(status, JSON.stringify(body)).toBe(201);
    expect(body.ownerParty).toEqual(w.customer);
    expect(await journalOf(w, `JV-${body.opnameNumber}`)).toBeNull();
    expect([await stockOf(w, x.id), await stockOf(w, b.id), await stockOf(w, w.item.id)]).toEqual([3_950, 2_000, 1_000]);
    const detail = await callRoute(stockOpnameRouter, 'get', '/:id', { params: { id: body.id } });
    expect(detail.body.ownerParty).toEqual(w.customer);
    const list = await callRoute(stockOpnameRouter, 'get', '/', { query: { search: body.opnameNumber } });
    expect(list.body.data[0].ownerParty).toEqual(w.customer);
  }), TIMEOUT);

  it('a shortage of processed goods is split between cost of goods sold and the loss account', inWorld(async (w) => {
    const loss = await mapLeaf(w, 'INVENTORY_LOSS');
    await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.bag, 100, 1_000, 'pcs');
    await runToll(w);
    // Four runs of the base item: 3 x 600 of 10.000 kg lost, and 350 of 1.000 kg in the run above. 2.150 / 31.000 = 6,9355%.
    for (const day of ['01-10', '01-20', '02-10']) {
      await recordRunMass(w.tx, w.userId, w.fyId, { day: w.day(day), inputItemId: w.rice.id, mainItemId: w.rice.id, byProductItemId: w.bran.id, inputKg: 10_000, mainKg: 9_200, byProductKg: 200 });
    }
    // A run without rice that lost nothing: it would lower the average of the company, not that of the rice.
    await recordRunMass(w.tx, w.userId, w.fyId, { day: w.day('02-12'), inputItemId: w.item.id, mainItemId: w.bran.id, inputKg: 10_000, mainKg: 10_000 });
    const rice = await variantOf(w, w.rice);
    const { status, body } = await count(w, [{ itemId: rice.id, actualStock: 585, expectedSystemStock: 650, reason: REASON }], w.customer.id);
    expect(status, JSON.stringify(body)).toBe(201);
    const [line] = body.items;
    // 650 kg x 6,9355% = 45,08075, cut to 3 decimals.
    expect([Number(line.limitQty), Number(line.normalQty), Number(line.aboveQty)]).toEqual([45.08, -45.08, -19.92]);
    // 65 of 650 kg of a book value of Rp 400.000: 40.000, of which 45,08 / 65 within the limit.
    const journal = (await journalOf(w, `JV-${body.opnameNumber}`))!;
    expect(journal[w.finished]).toBe(-40_000);
    expect(journal[w.accounts.cogs.id]).toBe(27_741.54);
    expect(journal[loss]).toBe(12_258.46);
  }), TIMEOUT);

  it('every difference needs a reason, a line that agrees does not', inWorld(async (w) => {
    const { x } = await threeOwners(w);
    for (const day of ['01-10', '01-20', '02-10']) {
      await recordRunMass(w.tx, w.userId, w.fyId, { day: w.day(day), inputItemId: w.item.id, mainItemId: w.rice.id, byProductItemId: w.bran.id, inputKg: 10_000, mainKg: 9_200, byProductKg: 200 });
    }
    const refused = await count(w, [{ itemId: x.id, actualStock: 3_999, expectedSystemStock: 4_000 }], w.customer.id);
    expect([refused.status, refused.body.code]).toEqual([400, OPNAME_REASON_REQUIRED]);
    expect(refused.body.error).toContain('setiap selisih barang titipan');
    expect(await stockOf(w, x.id)).toBe(4_000);
    expect((await count(w, [{ itemId: x.id, actualStock: 4_000, expectedSystemStock: 4_000 }], w.customer.id)).status).toBe(201);
  }), TIMEOUT);

  it('one count holds the goods of one owner', inWorld(async (w) => {
    const { x, b } = await threeOwners(w);
    const same = (itemId: string, qty: number): Line => ({ itemId, actualStock: qty, expectedSystemStock: qty });
    for (const make of [count, draft]) {
      for (const [lines, owner] of [
        [[same(w.item.id, 1_000), same(x.id, 4_000)], undefined],
        [[same(x.id, 4_000), same(b.id, 2_000)], w.customer.id],
        [[same(x.id, 4_000), same(w.item.id, 1_000)], w.customer.id],
      ] as const) {
        const refused = await make(w, [...lines], owner);
        expect([refused.status, refused.body.code]).toEqual([400, ITEM_CONSIGNED]);
      }
      const supplier = await make(w, [same(x.id, 4_000)], w.supplier.id);
      expect([supplier.status, supplier.body.code]).toEqual([400, CONSIGNMENT_OWNER_INVALID]);
    }
  }), TIMEOUT);

  it('the stock of a Customer who is no longer active can still be counted', inWorld(async (w) => {
    const { x } = await threeOwners(w);
    await w.tx.party.update({ where: { id: w.customer.id }, data: { isActive: false } });
    expect((await count(w, [{ itemId: x.id, actualStock: 4_000, expectedSystemStock: 4_000 }], w.customer.id)).status).toBe(201);
  }), TIMEOUT);

  it('the form gets own goods, or those of the Customer', inWorld(async (w) => {
    const { x, b } = await threeOwners(w);
    const ids = async (ownerPartyId?: string) => {
      const { body } = await callRoute(stockOpnameRouter, 'get', '/system-stock', { query: { warehouseId: w.warehouseA.id, date: w.day('03-15'), ...(ownerPartyId && { ownerPartyId }) } });
      return body.items.map((i: { itemId: string }) => i.itemId) as string[];
    };
    const own = await ids();
    expect(own).toContain(w.item.id);
    expect(own).not.toContain(x.id);
    expect(own).not.toContain(b.id);
    expect(await ids(w.customer.id)).toEqual([x.id]);
    const bad = await callRoute(stockOpnameRouter, 'get', '/system-stock', { query: { warehouseId: w.warehouseA.id, ownerPartyId: 'x' } });
    expect(bad.status).toBe(400);
  }), TIMEOUT);

  it('drafts: one per warehouse and owner, lines of the owner only, posted for the owner', inWorld(async (w) => {
    const { x, b } = await threeOwners(w);
    const ownDraft = await draft(w, [{ itemId: w.item.id, actualStock: 1_000, expectedSystemStock: 1_000 }]);
    expect(ownDraft.status, JSON.stringify(ownDraft.body)).toBe(201);
    const made = await draft(w, [{ itemId: x.id, actualStock: 3_950, expectedSystemStock: 4_000, reason: REASON }], w.customer.id);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.ownerParty).toEqual(w.customer);
    const second = await draft(w, [{ itemId: x.id, actualStock: 1, expectedSystemStock: 4_000 }], w.customer.id);
    expect([second.status, second.body.code]).toEqual([409, OPNAME_DRAFT_EXISTS]);
    const foreign = await callRoute(draftsRouter, 'patch', '/:id', {
      userId: w.userId, params: { id: made.body.id }, body: { versi: made.body.versi, items: [{ itemId: b.id, actualStock: 1, expectedSystemStock: 2_000 }] },
    });
    expect([foreign.status, foreign.body.code]).toEqual([400, ITEM_CONSIGNED]);

    const state1 = (await callRoute(limitsRouter, 'get', '/by-warehouse', {})).body.data.find((r: { warehouseId: string }) => r.warehouseId === w.warehouseA.id);
    expect(state1).toMatchObject({ itemsNeverCounted: 1, consignedNeverCounted: 2, openDraft: { id: ownDraft.body.id } });

    const posted = await callRoute(draftsRouter, 'post', '/:id/post', { userId: w.userId, params: { id: made.body.id }, body: { versi: made.body.versi } });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.ownerParty).toEqual(w.customer);
    expect([await stockOf(w, x.id), await stockOf(w, b.id), await stockOf(w, w.item.id)]).toEqual([3_950, 2_000, 1_000]);
  }), TIMEOUT);

  it('a count that waits for approval names the Customer and posts for that Customer', inWorld(async (w) => {
    const { x } = await threeOwners(w);
    const staff = await w.tx.user.create({
      data: { username: `it-l9-${Date.now().toString(36)}`, fullName: 'Staf Gudang L9', email: `l9-${Date.now()}@example.test`, passwordHash: 'x', role: 'IT_L9_TanpaBypass', isActive: true },
    });
    const queued = await count(w, [{ itemId: x.id, actualStock: 3_950, expectedSystemStock: 4_000, reason: REASON }], w.customer.id, staff.role, staff.id);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.request.payload._preview.ownerName).toBe(w.customer.name);
    expect(await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: w.userId })).toMatchObject({ ok: true });
    const posted = await w.tx.stockOpname.findFirstOrThrow({ where: { ownerPartyId: w.customer.id } });
    expect(posted.status).toBe('Submitted');
    expect(await stockOf(w, x.id)).toBe(3_950);
  }), TIMEOUT);
});
