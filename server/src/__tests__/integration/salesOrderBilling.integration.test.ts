/**
 * Integration test: `GET /delivery-orders/pending` hands the Sales Order's PPN, header discount and
 * other charges to the invoice of its notes (UI audit finding 5). Rollback transaction, fiscal year 2327.
 * An order of 100 kg x 100.000 (10 jt), discount 1 jt, charges 300.000, PPN 11%, delivered 60 + 40 kg:
 * - each note carries the order's totals and its own part (600.000 / 180.000, then 400.000 / 120.000);
 * - after the first is billed the second still gets 40%, a cancelled invoice counts no more, and the
 *   two invoices together equal the order's grand total;
 * - an invoice of two orders counts for each by the value of its notes; a note without an order has none.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import salesOrdersRouter from '../../routes/salesOrders';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { systemAccounts } from '../../services/systemAccounts';
import { createSalesFlowWorld, deliver, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2327;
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

/** Leaf account for a role, as a database may map it to a group account, which posting refuses. */
async function role(tx: Tx, name: string, rootType: 'ASSET' | 'REVENUE' | 'LIABILITY') {
  const account = await tx.account.create({ data: { name: `IT-${Y} ${name}`, accountNumber: `IT${Y}-${name}-${Date.now()}`, accountType: rootType, rootType } });
  await tx.systemAccountMapping.deleteMany({ where: { role: name } });
  await tx.systemAccountMapping.create({ data: { role: name, accountId: account.id } });
}

async function inWorld(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createSalesFlowWorld(tx, Y);
        await role(tx, 'SALES', 'REVENUE');
        await role(tx, 'AR', 'ASSET');
        await role(tx, 'TAX_OUTPUT', 'LIABILITY');
        systemAccounts.invalidateCache();
        await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 1_000, avg: 50_000, day: DAY });
        await fn(tx, w);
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

const post = (w: SalesFlowWorld, path: string, body: unknown, params = {}) => callRoute(salesOrdersRouter, 'post', path, { userId: w.userId, body, params });

interface Terms { quantity: number; potongan?: number; biayaLain?: number; taxPct?: number }

async function order(w: SalesFlowWorld, terms: Terms) {
  const { quantity, ...header } = terms;
  const made = await post(w, '/', {
    date: DAY, partyId: w.customer.id, ...header, items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity, unit: 'kg', rate: 100_000 }],
  });
  expect(made.status).toBe(201);
  await post(w, '/:id/submit', {}, { id: made.body.id });
  return made.body as { id: string; grandTotal: string; items: { id: string }[] };
}

async function ship(w: SalesFlowWorld, so: { id: string; items: { id: string }[] }, quantity: number): Promise<string> {
  const res = await post(w, '/:id/generate-do', { date: DAY, items: [{ salesOrderItemId: so.items[0].id, quantity, warehouseId: w.warehouseA.id }] }, { id: so.id });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}

interface Pending {
  id: string;
  items: { id: string; quantity: string; salesOrderItem: { rate: string } | null }[];
  salesOrder: Record<string, unknown> | null;
  billingShare: { taxPct: number; potongan: number; biayaLain: number } | null;
}

async function pending(w: SalesFlowWorld): Promise<Map<string, Pending>> {
  const res = await callRoute(deliveryOrdersRouter, 'get', '/pending', { query: { partyId: w.customer.id }, userId: w.userId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return new Map((res.body as Pending[]).map((n) => [n.id, n]));
}

/** An invoice that takes over what the list gives for the notes. */
async function bill(tx: Tx, w: SalesFlowWorld, notes: Pending[]) {
  const sum = (key: 'potongan' | 'biayaLain') => notes.reduce((s, n) => s + (n.billingShare?.[key] ?? 0), 0);
  const invoice = await submitSalesInvoiceInTx(tx, {
    date: DAY, partyId: w.customer.id, potongan: sum('potongan'), biayaLain: sum('biayaLain'),
    items: notes.flatMap((n) => n.items.map((l) => ({
      itemName: w.item.name, itemType: 'product' as const, inventoryItemId: w.item.id, deliveryOrderItemId: l.id,
      quantity: Number(l.quantity), unit: 'kg', rate: Number(l.salesOrderItem?.rate ?? 0), taxPct: n.billingShare?.taxPct ?? 0,
    }))),
  }, w.userId);
  return tx.salesInvoice.findUniqueOrThrow({ where: { id: invoice!.id } });
}

d('the invoice of a delivery takes over its part of the Sales Order', () => {
  it('two partial deliveries add up to the order; a cancelled invoice counts no more', () => inWorld(async (tx, w) => {
    const so = await order(w, { quantity: 100, potongan: 1_000_000, biayaLain: 300_000, taxPct: 11 });
    const [first, second] = [await ship(w, so, 60), await ship(w, so, 40)];
    const open = await pending(w);
    expect(open.get(first)).toMatchObject({
      salesOrder: { id: so.id, subtotal: 10_000_000, taxPct: 11, potongan: 1_000_000, biayaLain: 300_000, grandTotal: 10_400_000, billedAmount: 0 },
      billingShare: { taxPct: 11, potongan: 600_000, biayaLain: 180_000 },
    });

    const one = await bill(tx, w, [open.get(first)!]);
    const left = (await pending(w)).get(second)!;
    expect(left).toMatchObject({
      salesOrder: { billedAmount: 6_000_000, billedPotongan: 600_000, billedBiayaLain: 180_000 },
      billingShare: { potongan: 400_000, biayaLain: 120_000 },
    });
    const two = await bill(tx, w, [left]);
    expect(Number(one.grandTotal) + Number(two.grandTotal)).toBe(Number(so.grandTotal));

    await cancelSalesInvoiceInTx(tx, one.id);
    expect((await pending(w)).get(first)).toMatchObject({
      salesOrder: { billedAmount: 4_000_000, billedPotongan: 400_000 }, billingShare: { potongan: 600_000, biayaLain: 180_000 },
    });
  }));

  it('an invoice of two orders counts for each by the value of its notes; a note without an order has no part', () => inWorld(async (tx, w) => {
    const a = await order(w, { quantity: 40, potongan: 400_000 });
    const b = await order(w, { quantity: 10, potongan: 100_000 });
    const [a1, a2, b1] = [await ship(w, a, 30), await ship(w, a, 10), await ship(w, b, 10)];
    const loose = await deliver(tx, w, DAY, [{ qty: 5 }]);
    const open = await pending(w);
    expect(open.get(loose!.id)).toMatchObject({ salesOrder: null, billingShare: null });
    await bill(tx, w, [open.get(a1)!, open.get(b1)!]);
    expect((await pending(w)).get(a2)).toMatchObject({
      salesOrder: { billedAmount: 3_000_000, billedPotongan: 300_000 }, billingShare: { taxPct: 0, potongan: 100_000, biayaLain: 0 },
    });
  }));
});
