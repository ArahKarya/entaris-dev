/**
 * Routes of the Surat Jalan with types, prices and partial billing, and its approval requests (step 12
 * rules 10 and 28). Rollback transactions, fiscal year 2684.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import router from '../../routes/deliveryOrders';
import { invalidatePermissionCache } from '../../services/permissionService';
import { decideApproval } from '../../services/approvalDecision';
import { DO_APPROVED, DO_NEGATIVE_STOCK_SALES_ONLY, DO_PRICE_NOT_ALLOWED, DO_ZERO_PRICE } from '../../services/deliveryOrderRules';
import { STOCK_INSUFFICIENT } from '../../services/inventory/stockLocks';
import { createCapUser } from '../helpers/rbacFixture';
import { expectBookInLedger, inCostWorld, type CostWorld } from '../helpers/deliveryCostWorld';
import { deliver, glBalance, invoiceDelivery, receiveStock } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2684;
const DAY = `${Y}-03-10`;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (fn: (tx: Tx, w: CostWorld) => Promise<void>) => inCostWorld(prisma, Y, async (tx, w) => {
  state.tx = tx;
  invalidatePermissionCache();
  try {
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 10, avg: 1_000, day: `${Y}-03-01` });
    await fn(tx, w);
  } finally {
    state.tx = null;
    invalidatePermissionCache();
  }
});
const body = (w: CostWorld, quantity: number, more: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => ({
  date: DAY, partyId: w.customer.id, ...more,
  items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity, unit: 'kg', ...line }],
});
const post = (user: { userId: string; role?: string }, sent: unknown) => callRoute(router, 'post', '/', { ...user, body: sent });
const pending = async (w: CostWorld) => (await callRoute(router, 'get', '/pending', { userId: w.userId, query: { partyId: w.customer.id } })).body;
/** Someone who may approve, not the requester. */
const approver = (tx: Tx) => createCapUser(tx, ['approval.decide', 'inventory.negative_stock'], { perms: { approvals: 'edit' } });
const manager = (tx: Tx) => createCapUser(tx, ['approval.bypass']);
const NEGATIVE = { allowNegativeStock: true, negativeStockReason: 'Barang datang sore ini' };

d('approval of a Surat Jalan', () => {
  it('a sample by staff waits, valued at its cost, and posts its own journal when approved; a manager posts at once', () => inWorld(async (tx, w) => {
    const staff = await createCapUser(tx, []);
    const queued = await post(staff, body(w, 2, { noteType: 'SAMPLE' }));
    expect([queued.status, queued.body.pendingApproval, Number(queued.body.request.amount), queued.body.request.documentNumber])
      .toEqual([202, true, 2_000, 'Surat Jalan Sampel (menunggu approval)']);
    expect(await tx.deliveryOrder.count({ where: { partyId: w.customer.id } })).toBe(0);

    const { userId } = await approver(tx);
    expect(await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: userId })).toMatchObject({ ok: true });
    expect((await glBalance(tx, w.sample)).toNumber()).toBe(2_000);
    await expectBookInLedger(tx, w);

    const direct = await post(await manager(tx), body(w, 1, { noteType: 'DONATION' }));
    expect([direct.status, direct.body.billingStatus]).toEqual([201, 'NotBillable']);
    expect((await glBalance(tx, w.donation)).toNumber()).toBe(1_000);
  }));

  it('a sample of a PKP company waits at its cost plus the VAT its journal posts', () => inWorld(async (tx, w) => {
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
    const settings = await tx.companySettings.findFirst({ select: { id: true } });
    const pkp = { taxStatus: 'PKP' as const, pkpSince: new Date(`${Y}-01-01`), pkpUntil: null, defaultVatPct: 11 };
    if (settings) await tx.companySettings.update({ where: { id: settings.id }, data: pkp });
    else await tx.companySettings.create({ data: { name: 'IT', ...pkp } as never });
    const queued = await post(await createCapUser(tx, []), body(w, 2, { noteType: 'SAMPLE' }));
    expect([queued.status, Number(queued.body.request.amount)]).toEqual([202, 2_220]);
    const { userId } = await approver(tx);
    expect(await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: userId })).toMatchObject({ ok: true });
    expect((await glBalance(tx, w.sample)).toNumber()).toBe(2_220);
  }));

  it('a sale by staff posts at once; a consignment return of own goods is refused', () => inWorld(async (tx, w) => {
    const staff = await createCapUser(tx, []);
    expect((await post(staff, body(w, 2))).status).toBe(201);
    expect((await post(staff, body(w, 2, { noteType: 'CONSIGNMENT_RETURN' }))).status).toBe(400);
  }));

  it('negative stock waits only for a sale; a sample with too little stock is refused, also when approved', () => inWorld(async (tx, w) => {
    const staff = await createCapUser(tx, []);
    expect(await post(staff, body(w, 20, { noteType: 'SAMPLE', ...NEGATIVE }))).toMatchObject({ status: 400, body: { code: DO_NEGATIVE_STOCK_SALES_ONLY } });
    expect((await post(staff, body(w, 20, NEGATIVE))).status).toBe(202);

    const queued = await post(staff, body(w, 20, { noteType: 'SAMPLE' }));
    const { userId } = await approver(tx);
    expect(await decideApproval({ requestId: queued.body.request.id, action: 'approve', actorUserId: userId })).toMatchObject({ ok: false, code: STOCK_INSUFFICIENT });
    expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: queued.body.request.id } })).status).toBe('Pending');
  }));

  it('requests queued on v4.2.5, a Surat Jalan and a return, are approved after the upgrade', () => inWorld(async (tx, w) => {
    const { userId } = await approver(tx);
    const queue = (documentType: string, payload: object) => tx.approvalRequest.create({
      data: { documentType, documentNumber: 'lama', amount: 0, payload: payload as Prisma.InputJsonValue, requestedBy: w.userId, status: 'Pending' },
    });
    const note = await deliver(tx, w, DAY, [{ qty: 5 }]);
    const invoice = await invoiceDelivery(tx, w, DAY, note, { rate: 2_000 });
    const returned = await queue('SalesReturn', {
      salesInvoiceId: invoice.id, date: DAY, items: [{ salesInvoiceItemId: invoice.items[0]!.id, quantity: 2, restock: true, warehouseId: w.warehouseA.id }],
    });
    expect(await decideApproval({ requestId: returned.id, action: 'approve', actorUserId: userId })).toMatchObject({ ok: true });
    expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(3_000);

    const negative = await queue('DeliveryOrder', body(w, 8, NEGATIVE));
    const done = await decideApproval({ requestId: negative.id, action: 'approve', actorUserId: userId });
    expect(done).toMatchObject({ ok: true });
    expect(await tx.deliveryOrder.findFirstOrThrow({ where: { doNumber: done.docNumber } })).toMatchObject({ noteType: 'SALES', costPostedBy: 'NOTE', billingStatus: 'Unbilled' });
    await expectBookInLedger(tx, w);
  }));

  it('who must ask for approval cannot change an approved sample, but may still change a sale', () => inWorld(async (tx, w) => {
    const clerk = await createCapUser(tx, ['doc.cancel']);
    const sample = (await post(await manager(tx), body(w, 1, { noteType: 'SAMPLE' }))).body;
    const sale = (await post({ userId: w.userId }, body(w, 1))).body;
    const put = (id: string, quantity: number) => callRoute(router, 'put', '/:id', { ...clerk, params: { id }, body: body(w, quantity) });
    expect(await put(sample.id, 5)).toMatchObject({ status: 400, body: { code: DO_APPROVED } });
    expect((await put(sale.id, 2)).status).toBe(200);
  }));
});

d('open quantity and prices', () => {
  it('the notes to bill show what is left of each line', () => inWorld(async (tx, w) => {
    const note = await deliver(tx, w, DAY, [{ qty: 10 }]);
    const [line] = note.items;
    const first = await invoiceDelivery(tx, w, DAY, { items: [{ id: line!.id, quantity: 6 }] }, { rate: 2_000 });
    expect(await pending(w)).toMatchObject([{ id: note.id, billingStatus: 'Partial', items: [{ id: line!.id, openQty: 4 }] }]);
    const list = async (status: string) => (await callRoute(router, 'get', '/', { userId: w.userId, query: { partyId: w.customer.id, status } })).body.total;
    expect([await list('Submitted'), await list('Invoiced')]).toEqual([1, 0]);
    const second = await invoiceDelivery(tx, w, DAY, { items: [{ id: line!.id, quantity: 4 }] }, { rate: 2_000 });
    expect(await pending(w)).toEqual([]);
    expect([await list('Submitted'), await list('Invoiced')]).toEqual([0, 1]);
    const detail = await callRoute(router, 'get', '/:id', { userId: w.userId, params: { id: note.id } });
    expect(detail.body.invoices.map((i: { id: string }) => i.id)).toEqual([first.id, second.id]);
  }));

  it('prices are saved with who set them, cleared with null, and refused at Rp0 or on a sample', () => inWorld(async (tx, w) => {
    const sale = (await post({ userId: w.userId }, body(w, 1, {}, { price: 90_000 }))).body;
    const prices = (id: string, items: unknown[]) => callRoute(router, 'put', '/:id/prices', { userId: w.userId, params: { id }, body: { items } });
    const lineId = sale.items[0].id;
    const saved = await prices(sale.id, [{ deliveryOrderItemId: lineId, price: 95_000, discountPct: 10 }]);
    expect(saved.status).toBe(200);
    expect([Number(saved.body.items[0].price), Number(saved.body.items[0].priceDiscount), saved.body.items[0].priceSetBy]).toEqual([95_000, 10, w.userId]);
    expect(await prices(sale.id, [{ deliveryOrderItemId: lineId, price: 0 }])).toMatchObject({ status: 400, body: { code: DO_ZERO_PRICE } });
    expect((await prices(sale.id, [{ deliveryOrderItemId: lineId, price: null }])).body.items[0]).toMatchObject({ price: null, priceSetBy: null });
    expect(await post({ userId: w.userId }, body(w, 1, {}, { price: 0 }))).toMatchObject({ status: 400, body: { code: DO_ZERO_PRICE } });
    expect(await post({ userId: w.userId }, body(w, 1, { noteType: 'SAMPLE' }, { price: 5 }))).toMatchObject({ status: 400, body: { code: DO_PRICE_NOT_ALLOWED } });
  }));
});
