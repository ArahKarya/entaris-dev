/**
 * Integration test: a stock item is written in its stock unit in every document (UI audit finding 4).
 * Stock is never converted, so "1 Ton" of an item kept in kg used to move 1 kg.
 *
 * Rollback transaction (helpers/salesFlowFixture.ts, item in kg, fiscal year 2326). Another unit is
 * 400 STOCK_UNIT_MISMATCH, with nothing written, in: quotation, proforma, Sales Order (create, edit,
 * submit of an older draft, delivery of an older order), delivery note (create, edit, and before it
 * is queued for the negative stock approval), temporary note, Purchase Order (create, edit, submit
 * of an older draft) and goods receipt. The same unit in another case passes; a line without a stock
 * item keeps its free unit; an offer line without a unit gets the item's.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import salesOrdersRouter from '../../routes/salesOrders';
import quotationsRouter from '../../routes/quotations';
import proformaInvoicesRouter from '../../routes/proformaInvoices';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import temporaryNotesRouter from '../../routes/temporaryDeliveryNotes';
import purchaseOrdersRouter from '../../routes/purchaseOrders';
import goodsReceiptsRouter from '../../routes/goodsReceipts';
import { translateMessage } from '../../i18n/translateMessage';
import { systemAccounts } from '../../services/systemAccounts';
import { STOCK_UNIT_MISMATCH } from '../../services/inventory/stockUnit';
import { bookOf, createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2326;
const DAY = `${Y}-05-20`;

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

class RollbackSentinel extends Error {}

async function inWorld(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx, await createSalesFlowWorld(tx, Y));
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

const post = (w: SalesFlowWorld, router: Router, body: unknown, path = '/', params = {}) =>
  callRoute(router, 'post', path, { userId: w.userId, body, params });

function expectRefused(res: RouteResult, w: SalesFlowWorld) {
  expect(res.body).toMatchObject({ code: STOCK_UNIT_MISMATCH });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain(`'${w.item.name}'`);
  expect(res.body.error).toContain('kg');
  expect(res.body.error).toContain('Ton');
  expect(translateMessage(res.body.error, 'en')).not.toBe(res.body.error);
}

const stockLine = (w: SalesFlowWorld, unit: string | undefined, extra: Record<string, unknown> = {}) => ({
  inventoryItemId: w.item.id, itemName: w.item.name, quantity: 1, ...(unit ? { unit } : {}), rate: 5_000, ...extra,
});
const offer = (w: SalesFlowWorld, items: unknown[]) => ({ date: DAY, validUntil: `${Y}-06-20`, partyId: w.customer.id, items });
const order = (w: SalesFlowWorld, unit: string) => ({ date: DAY, partyId: w.customer.id, items: [stockLine(w, unit)] });
const note = (w: SalesFlowWorld, unit: string, extra: Record<string, unknown> = {}) => ({
  date: DAY, partyId: w.customer.id, items: [stockLine(w, unit, { warehouseId: w.warehouseA.id })], ...extra,
});
const po = (w: SalesFlowWorld, unit: string, saveAs = 'submit') => ({
  date: DAY, partyId: w.supplier.id, saveAs, items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 1, unit, estimatedRate: 5_000 }],
});
const stt = (w: SalesFlowWorld, unit: string) => ({
  date: DAY, partyId: w.supplier.id,
  items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 1, unit, lockedUnitCost: 5_000 }],
});

d('a stock item is written in its stock unit', () => {
  it('quotation and proforma: create and edit; no unit takes the item unit, other lines keep theirs', () => inWorld(async (_tx, w) => {
    for (const router of [quotationsRouter, proformaInvoicesRouter]) {
      expectRefused(await post(w, router, offer(w, [stockLine(w, 'Ton')])), w);
      const made = await post(w, router, offer(w, [stockLine(w, undefined), { itemName: 'Ongkos kirim', quantity: 1, unit: 'Ton', rate: 1 }]));
      expect(made.status).toBe(201);
      const units = (made.body.items as { inventoryItemId: string | null; unit: string }[]).map((i) => [!!i.inventoryItemId, i.unit]);
      expect(units).toEqual(expect.arrayContaining([[true, 'kg'], [false, 'Ton']]));
      const edit = await callRoute(router, 'put', '/:id', { userId: w.userId, params: { id: made.body.id }, body: offer(w, [stockLine(w, 'Ton')]) });
      expectRefused(edit, w);
    }
  }));

  it('Sales Order: create, edit, submit of an older draft, delivery of an older order', () => inWorld(async (tx, w) => {
    expectRefused(await post(w, salesOrdersRouter, order(w, 'Ton')), w);
    const made = await post(w, salesOrdersRouter, order(w, 'Kg'));
    expect(made.status).toBe(201);
    const params = { id: made.body.id as string };
    expectRefused(await callRoute(salesOrdersRouter, 'put', '/:id', { userId: w.userId, params, body: order(w, 'Ton') }), w);

    await tx.salesOrderItem.updateMany({ where: { salesOrderId: params.id }, data: { unit: 'Ton' } });
    expectRefused(await post(w, salesOrdersRouter, {}, '/:id/submit', params), w);
    await tx.salesOrder.update({ where: { id: params.id }, data: { status: 'Submitted' } });
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 4_000, day: DAY });
    const before = await bookOf(tx, w.item.id);
    const delivery = await post(w, salesOrdersRouter, {
      date: DAY, items: [{ salesOrderItemId: made.body.items[0].id, quantity: 1, warehouseId: w.warehouseA.id }],
    }, '/:id/generate-do', params);
    expectRefused(delivery, w);
    expect(delivery.body.error).toContain(made.body.soNumber);
    expect(await bookOf(tx, w.item.id)).toEqual(before);
  }));

  it('delivery note: create, edit, and the negative stock queue', () => inWorld(async (tx, w) => {
    await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 100, avg: 4_000, day: DAY });
    expectRefused(await post(w, deliveryOrdersRouter, note(w, 'Ton')), w);
    const made = await post(w, deliveryOrdersRouter, note(w, 'KG'));
    expect(made.status).toBe(201);
    const before = await bookOf(tx, w.item.id);
    const editor = await createCapUser(tx, ['doc.cancel']);
    expectRefused(await callRoute(deliveryOrdersRouter, 'put', '/:id', { ...editor, params: { id: made.body.id }, body: note(w, 'Ton') }), w);
    expect(await bookOf(tx, w.item.id)).toEqual(before);

    const staff = await createCapUser(tx, []);
    const requests = await tx.approvalRequest.count();
    const queued = await callRoute(deliveryOrdersRouter, 'post', '/', {
      ...staff, body: note(w, 'Ton', { allowNegativeStock: true, negativeStockReason: 'barang sudah di truk' }),
    });
    expectRefused(queued, w);
    expect(await tx.approvalRequest.count()).toBe(requests);
  }));

  it('temporary delivery note: create and edit', () => inWorld(async (_tx, w) => {
    expectRefused(await post(w, temporaryNotesRouter, note(w, 'Ton')), w);
    const made = await post(w, temporaryNotesRouter, note(w, 'kg'));
    expect(made.status).toBe(201);
    expectRefused(await callRoute(temporaryNotesRouter, 'put', '/:id', { userId: w.userId, params: { id: made.body.id }, body: note(w, 'Ton') }), w);
  }));

  it('Purchase Order (create, edit, submit of an older draft) and goods receipt', () => inWorld(async (tx, w) => {
    expectRefused(await post(w, purchaseOrdersRouter, po(w, 'Ton')), w);
    const made = await post(w, purchaseOrdersRouter, po(w, 'Kg', 'draft'));
    expect(made.status).toBe(201);
    const params = { id: made.body.id as string };
    expectRefused(await callRoute(purchaseOrdersRouter, 'put', '/:id', { userId: w.userId, params, body: po(w, 'Ton') }), w);
    await tx.purchaseOrderItem.updateMany({ where: { purchaseOrderId: params.id }, data: { unit: 'Ton' } });
    expectRefused(await post(w, purchaseOrdersRouter, {}, '/:id/submit', params), w);

    expectRefused(await post(w, goodsReceiptsRouter, stt(w, 'Ton')), w);
    expect((await bookOf(tx, w.item.id)).stock).toBe('0.000');
    expect((await post(w, goodsReceiptsRouter, stt(w, 'KG'))).status).toBe(201);
  }));
});
