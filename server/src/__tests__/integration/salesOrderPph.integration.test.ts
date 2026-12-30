/**
 * Integration test: the PPh of a quotation follows its Sales Order to the Invoice, so every document of
 * the chain has the same total. Rollback transaction, fiscal year 2336; SALES, AR and TAX_OUTPUT on leaf
 * accounts of the fixture, PPh on the ledger's own 1.5.4.
 * - quotation (discounts, potongan, biaya lain, mixed PPh) -> order -> notes -> Invoices: equal totals,
 *   DR 1.5.4 = the PPh of the order, also over two partial deliveries; the proforma has the same total;
 * - an order without a quotation and one without PPh;
 * - pphPct left out: kept from the order (edit) or the quotation (create), refused when it is not clear;
 * - the migration's folder and loose pair hold the same block, and an order line from before it reads 0.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import proformaInvoicesRouter from '../../routes/proformaInvoices';
import quotationsRouter from '../../routes/quotations';
import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import { SALES_ORDER_PPH_UNCLEAR } from '../../services/salesOrderPph';
import { systemAccounts } from '../../services/systemAccounts';
import { createSalesFlowWorld, glBalance, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2336;
const DAY = `${Y}-05-20`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends SalesFlowWorld { ar: string; pph: string }

async function role(tx: Tx, name: string, rootType: 'ASSET' | 'REVENUE' | 'LIABILITY'): Promise<string> {
  const account = await tx.account.create({ data: { name: `IT-${Y} ${name}`, accountNumber: `IT${Y}-${name}-${Date.now()}`, accountType: rootType, rootType } });
  await tx.systemAccountMapping.deleteMany({ where: { role: name } });
  await tx.systemAccountMapping.create({ data: { role: name, accountId: account.id } });
  return account.id;
}

const inWorld = (fn: (tx: Tx, w: World) => Promise<void>) => async () => {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createSalesFlowWorld(tx, Y);
        await role(tx, 'SALES', 'REVENUE');
        await role(tx, 'TAX_OUTPUT', 'LIABILITY');
        const ar = await role(tx, 'AR', 'ASSET');
        const pph = await tx.account.findFirstOrThrow({ where: { accountNumber: '1.5.4' } });
        systemAccounts.invalidateCache();
        await receiveStock(tx, base, { warehouseId: base.warehouseA.id, qty: 1_000, avg: 5_000, day: DAY });
        await fn(tx, { ...base, ar, pph: pph.id });
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
};

type Router = Parameters<typeof callRoute>[0];
type Method = Parameters<typeof callRoute>[1];

async function call(w: World, router: Router, method: Method, path: string, body: unknown, status: number, id?: string) {
  const res = await callRoute(router, method, path, { userId: w.userId, body, params: id ? { id } : {} });
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}

interface Line { itemName: string; inventoryItemId?: string | null; quantity: number; unit: string; rate: number; discount?: number; pphPct?: number | null }
interface OrderDoc { id: string; subtotal: string; grandTotal: string; items: { id: string; itemName: string; quantity: string; rate: string; discount: string; pphPct: string }[] }

const rice = (w: World, over: Partial<Line> = {}): Line => ({ itemName: w.item.name, inventoryItemId: w.item.id, quantity: 100, unit: 'kg', rate: 13_333, ...over });
const freight = (over: Partial<Line> = {}): Line => ({ itemName: 'Ongkos kirim', inventoryItemId: null, quantity: 3, unit: 'rit', rate: 250_000, ...over });

async function quote(w: World, items: Line[], header: { potongan?: number; biayaLain?: number } = {}, taxPct = 11) {
  const made = await call(w, quotationsRouter, 'post', '/', {
    date: DAY, validUntil: DAY, partyId: w.customer.id, ...header,
    items: items.map((l) => ({ ...l, itemType: l.inventoryItemId ? 'product' : 'service', taxPct })),
  }, 201);
  await state.tx!.quotation.update({ where: { id: made.id }, data: { status: 'Accepted' } });
  return made as { id: string; grandTotal: string };
}

const orderBody = (w: World, items: Line[], header: Record<string, unknown> = {}) => ({ date: DAY, partyId: w.customer.id, taxPct: 11, ...header, items });
const order = (w: World, items: Line[], header: Record<string, unknown> = {}): Promise<OrderDoc> =>
  call(w, salesOrdersRouter, 'post', '/', orderBody(w, items, header), 201);
const edit = (w: World, id: string, items: Line[], header: Record<string, unknown> = {}, status = 200) =>
  call(w, salesOrdersRouter, 'put', '/:id', orderBody(w, items, header), status, id);

async function ship(w: World, so: OrderDoc, quantities: number[]): Promise<string> {
  const note = await call(w, salesOrdersRouter, 'post', '/:id/generate-do', {
    date: DAY, items: so.items.map((l, i) => ({ salesOrderItemId: l.id, quantity: quantities[i], warehouseId: w.warehouseA.id })).filter((l) => l.quantity > 0),
  }, 201, so.id);
  return note.id;
}

interface PendingLine { id: string; itemName: string; inventoryItemId: string | null; quantity: string; unit: string; salesOrderItem: { rate: string; discount: string; pphPct: string } }
interface PendingNote { id: string; items: PendingLine[]; billingShare: { taxPct: number; potongan: number; biayaLain: number } }

/** The Invoice of one note with what GET /delivery-orders/pending hands over, as the form and AIRA send it. */
async function bill(w: World, noteId: string) {
  const res = await callRoute(deliveryOrdersRouter, 'get', '/pending', { userId: w.userId, query: { partyId: w.customer.id } });
  const note = (res.body as PendingNote[]).find((n) => n.id === noteId)!;
  const { taxPct, potongan, biayaLain } = note.billingShare;
  const invoice = await call(w, salesRouter, 'post', '/', {
    date: DAY, partyId: w.customer.id, potongan, biayaLain,
    items: note.items.map((l) => ({
      itemName: l.itemName, inventoryItemId: l.inventoryItemId, deliveryOrderItemId: l.id, quantity: Number(l.quantity), unit: l.unit, taxPct,
      rate: Number(l.salesOrderItem.rate), discount: Number(l.salesOrderItem.discount), pphPct: Number(l.salesOrderItem.pphPct),
    })),
  }, 201);
  return state.tx!.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id } });
}

const submit = (w: World, so: OrderDoc) => call(w, salesOrdersRouter, 'post', '/:id/submit', {}, 200, so.id);
const rates = (so: OrderDoc) => Object.fromEntries(so.items.map((l) => [l.itemName === 'Ongkos kirim' ? 'freight' : 'rice', Number(l.pphPct)]));

d('PPh from the quotation through the Sales Order to the Invoice', () => {
  // 100 x 13.333 less 2,5% = 1.299.967,50 and 3 x 250.000 = 750.000: subtotal 2.049.967,50;
  // PPN 11% 225.496,43; PPh 0,25% + 2% = 3.249,92 + 15.000 = 18.249,92; - 50.000 + 20.000.
  const mixed = (w: World): Line[] => [rice(w, { discount: 2.5, pphPct: 0.25 }), freight({ pphPct: 2 })];
  const header = { potongan: 50_000, biayaLain: 20_000 };
  const TOTAL = 2_227_214.01;

  it('equal totals on quotation, order, proforma and Invoice, and DR 1.5.4 for the PPh', inWorld(async (tx, w) => {
    const q = await quote(w, mixed(w), header);
    expect(Number(q.grandTotal)).toBe(TOTAL);
    const so = await order(w, mixed(w), { ...header, quotationId: q.id });
    expect(Number(so.grandTotal)).toBe(TOTAL);
    expect(rates(so)).toEqual({ rice: 0.25, freight: 2 });
    expect(Number((await call(w, salesOrdersRouter, 'get', '/:id', undefined, 200, so.id)).depositSummary.grandTotal)).toBe(TOTAL);

    const proforma = await call(w, proformaInvoicesRouter, 'post', '/', {
      date: DAY, validUntil: DAY, partyId: w.customer.id, salesOrderId: so.id, ...header,
      items: so.items.map((l) => ({ itemName: l.itemName, itemType: 'service', quantity: Number(l.quantity), rate: Number(l.rate), discount: Number(l.discount), taxPct: 11, pphPct: Number(l.pphPct) })),
    }, 201);
    expect(Number(proforma.grandTotal)).toBe(TOTAL);

    await submit(w, so);
    const before = await glBalance(tx, w.pph);
    const invoice = await bill(w, await ship(w, so, so.items.map((l) => Number(l.quantity))));
    expect(Number(invoice.grandTotal)).toBe(TOTAL);
    expect((await glBalance(tx, w.pph)).minus(before).toNumber()).toBe(18_249.92);
    expect((await glBalance(tx, w.ar)).toNumber()).toBe(TOTAL);
  }));

  it('partial deliveries: each Invoice has the PPh of its goods, together the order', inWorld(async (tx, w) => {
    const so = await order(w, [rice(w, { rate: 10_000, pphPct: 2 }), freight({ rate: 100_000, pphPct: 0 })], { potongan: 100_000 });
    // 1.300.000 + 143.000 - 20.000 - 100.000
    expect(Number(so.grandTotal)).toBe(1_323_000);
    await submit(w, so);
    const before = await glBalance(tx, w.pph);
    const part = (riceQty: number, freightQty: number) => so.items.map((l) => (l.itemName === 'Ongkos kirim' ? freightQty : riceQty));
    const one = await bill(w, await ship(w, so, part(60, 0)));
    expect((await glBalance(tx, w.pph)).minus(before).toNumber()).toBe(12_000);
    const two = await bill(w, await ship(w, so, part(40, 3)));
    expect((await glBalance(tx, w.pph)).minus(before).toNumber()).toBe(20_000);
    expect(Number(one.grandTotal) + Number(two.grandTotal)).toBe(1_323_000);
  }));

  it('an order without PPh keeps the total it had, and its Invoice has no PPh journal', inWorld(async (tx, w) => {
    const so = await order(w, [rice(w, { rate: 10_000 })]);
    expect([Number(so.grandTotal), Number(so.items[0].pphPct)]).toEqual([1_110_000, 0]);
    await submit(w, so);
    const before = await glBalance(tx, w.pph);
    expect(Number((await bill(w, await ship(w, so, [100]))).grandTotal)).toBe(1_110_000);
    expect((await glBalance(tx, w.pph)).toString()).toBe(before.toString());
  }));

  it('an edit that leaves pphPct out keeps it; 0 removes it; an unclear one is refused and changes nothing', inWorld(async (_tx, w) => {
    const so = await order(w, mixed(w), header);
    const kept = await edit(w, so.id, [freight(), rice(w, { discount: 2.5, pphPct: null })], header);
    expect(rates(kept)).toEqual({ rice: 0.25, freight: 2 });
    expect(Number(kept.grandTotal)).toBe(TOTAL);

    const refused = await edit(w, so.id, [rice(w, { discount: 2.5 }), freight({ itemName: 'Ongkos kirim Jakarta' })], header, 400);
    expect(refused.code).toBe(SALES_ORDER_PPH_UNCLEAR);
    expect(Number((await call(w, salesOrdersRouter, 'get', '/:id', undefined, 200, so.id)).grandTotal)).toBe(TOTAL);

    const removed = await edit(w, so.id, [rice(w, { discount: 2.5, pphPct: 0 }), freight({ pphPct: 0 })], header);
    expect(Number(removed.grandTotal)).toBe(2_245_463.93);
  }));

  it('a new order that leaves pphPct out takes the PPh of its quotation', inWorld(async (_tx, w) => {
    const q = await quote(w, mixed(w), header);
    const so = await order(w, [rice(w, { discount: 2.5 }), freight()], { ...header, quotationId: q.id });
    expect(rates(so)).toEqual({ rice: 0.25, freight: 2 });
    expect(so.grandTotal.toString()).toBe(q.grandTotal.toString());
  }));

  it('PPh outside 0 to 100 is refused', inWorld(async (_tx, w) => {
    await call(w, salesOrdersRouter, 'post', '/', orderBody(w, [rice(w, { pphPct: 101 })]), 400);
    await call(w, salesOrdersRouter, 'post', '/', orderBody(w, [rice(w, { pphPct: -1 })]), 400);
  }));

  it('a line stored without the column reads 0', inWorld(async (tx, w) => {
    const so = await order(w, [rice(w, { rate: 10_000 })]);
    await tx.$executeRaw`INSERT INTO sales_order_items (id, sales_order_id, item_name, quantity, unit, rate, amount) VALUES (${`old-${so.id}`}, ${so.id}, 'Lama', 1, 'kg', 1, 1)`;
    expect(Number((await tx.salesOrderItem.findUniqueOrThrow({ where: { id: `old-${so.id}` } })).pphPct)).toBe(0);
  }));
});

describe('migration 20261227010000_sales_order_item_pph', () => {
  it('the folder and its loose pair hold the same block', () => {
    const name = join(__dirname, '../../../prisma/migrations/20261227010000_sales_order_item_pph');
    const block = (file: string) => readFileSync(file, 'utf8').match(/DO \$sales_order_item_pph\$[\s\S]*\$sales_order_item_pph\$;/)![0];
    expect(block(`${name}/migration.sql`)).toBe(block(`${name}_loose.sql`));
  });
});
