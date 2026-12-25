/**
 * Integration test: a full edit (PUT) of a delivery note keeps its customer and its Sales Order
 * line links (E4-R14, S-43, PR-8.E1), on fixtures made here inside a rollback transaction
 * (helpers/salesFlowFixture.ts, stock from helpers/inventoryFixture.ts):
 * - a note made from a Sales Order of PT A cannot move to PT B (400 DO_CUSTOMER_LOCKED), nor can a
 *   note a Surat Jalan Sementara is linked to; a standalone note still can;
 * - a Sales Order with two lines of the same rice (1.000 and 100 kg) delivered on one note keeps
 *   delivered 1.000 and 100 after an edit that sends each line's salesOrderItemId, and 1.000 and 90
 *   after the second line drops to 90;
 * - without salesOrderItemId the line is linked only when the Sales Order has exactly one line of
 *   the item; two candidates are refused (DO_SO_LINE_AMBIGUOUS) and nothing changes;
 * - a salesOrderItemId of another Sales Order, of another item, or on a standalone note is refused
 *   (DO_SO_LINE_INVALID).
 * Edits run as a role holding only doc.cancel (helpers/rbacFixture.ts).
 * Every scenario ends with assertLedgerInvariant (warehouses included). Fiscal year 2320.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createSalesFlowWorld, deliver, type SalesFlowWorld } from '../helpers/salesFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { createTemporaryNoteInTx } from '../../services/temporaryDeliveryNote';
import { DELIVERY_ORDER_SO_LINE_AMBIGUOUS, DELIVERY_ORDER_SO_LINE_INVALID } from '../../services/salesOrderDelivery';
import { DELIVERY_ORDER_CUSTOMER_LOCKED } from '../../services/deliveryOrderEdit';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import salesOrdersRouter from '../../routes/salesOrders';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2320;
const DAY = `${YEAR}-03-05`;
const LATER = `${YEAR}-03-09`;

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

interface World extends SalesFlowWorld {
  otherCustomer: { id: string };
  otherItem: { id: string; name: string };
  /** A role holding only doc.cancel, which PUT /delivery-orders/:id requires. */
  editor: { userId: string; role: string };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const base = await createSalesFlowWorld(tx, YEAR);
        const otherCustomer = await tx.party.create({ data: { name: `IT-E1 PT B ${base.item.id.slice(0, 8)}`, partyType: 'Customer', isActive: true } });
        const other = await tx.inventoryItem.create({
          data: { code: `E1-${base.item.id.slice(0, 8)}`, name: `Jagung E1 ${base.item.id.slice(0, 8)}`, unit: 'kg', isActive: true, accountId: base.accounts.inventory.id },
        });
        const editor = await createCapUser(tx, ['doc.cancel']);
        const w: World = { ...base, otherCustomer, otherItem: { id: other.id, name: other.name }, editor };
        for (const itemId of [w.item.id, w.otherItem.id]) {
          await seedStock(tx, { itemId, warehouseId: w.warehouseA.id, qty: 5_000, avg: 10_000, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
        }
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id, w.otherItem.id], { warehouses: true });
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

/** A Submitted Sales Order of the world's customer, one line per entry (rate 12.000). */
async function salesOrder(tx: Tx, w: World, lines: { qty: number; itemId?: string; name?: string }[]) {
  return tx.salesOrder.create({
    data: {
      soNumber: `SO-E1-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      date: new Date(`${DAY}T00:00:00.000Z`),
      partyId: w.customer.id,
      status: 'Submitted',
      subtotal: 0,
      grandTotal: 0,
      fiscalYearId: w.fyId,
      createdBy: w.userId,
      items: {
        create: lines.map((l) => ({
          inventoryItemId: l.itemId ?? w.item.id, itemName: l.name ?? w.item.name, quantity: l.qty, unit: 'kg', rate: 12_000, amount: l.qty * 12_000,
        })),
      },
    },
    include: { items: { orderBy: { quantity: 'desc' } } },
  });
}

/** Ships every Sales Order line in full on one note through POST /sales-orders/:id/generate-do. */
async function generateDo(w: World, so: { id: string; items: { id: string; quantity: unknown }[] }) {
  const res = await callRoute(salesOrdersRouter, 'post', '/:id/generate-do', {
    params: { id: so.id },
    userId: w.userId,
    body: { date: DAY, items: so.items.map((it) => ({ salesOrderItemId: it.id, quantity: Number(it.quantity), warehouseId: w.warehouseA.id })) },
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; items: { id: string; salesOrderItemId: string | null; quantity: unknown }[] };
}

type EditLine = { qty: number; salesOrderItemId?: string; itemId?: string; name?: string };

function putEdit(w: World, doId: string, opts: { partyId?: string; date?: string; lines: EditLine[] }) {
  return callRoute(deliveryOrdersRouter, 'put', '/:id', {
    params: { id: doId },
    ...w.editor,
    body: {
      date: opts.date ?? LATER,
      partyId: opts.partyId ?? w.customer.id,
      driverName: 'Sopir E1',
      items: opts.lines.map((l) => ({
        inventoryItemId: l.itemId ?? w.item.id, warehouseId: w.warehouseA.id, itemName: l.name ?? w.item.name,
        quantity: l.qty, unit: 'kg', ...(l.salesOrderItemId ? { salesOrderItemId: l.salesOrderItemId } : {}),
      })),
    },
  });
}

async function delivered(tx: Tx, soId: string) {
  const items = await tx.salesOrderItem.findMany({ where: { salesOrderId: soId }, orderBy: { quantity: 'desc' } });
  return items.map((it) => it.deliveredQty.toFixed(3));
}

/** The note's lines as [quantity, salesOrderItemId], in quantity order. */
async function links(tx: Tx, doId: string) {
  const lines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: doId }, orderBy: { quantity: 'desc' } });
  return lines.map((l) => [l.quantity.toFixed(3), l.salesOrderItemId]);
}

d('delivery note edit: customer locked, Sales Order line links explicit (E4-R14)', () => {
  it('refuses moving a note made from a Sales Order of PT A to PT B (400), the note stays as it was', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 1_000 }]);
      const doc = await generateDo(w, so);
      const res = await putEdit(w, doc.id, { partyId: w.otherCustomer.id, lines: [{ qty: 1_000, salesOrderItemId: so.items[0]!.id }] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_ORDER_CUSTOMER_LOCKED);
      const after = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: doc.id } });
      expect(after.partyId).toBe(w.customer.id);
      expect(after.driverName).toBeNull();
      expect(await delivered(tx, so.id)).toEqual(['1000.000']);
    });
  });

  it('refuses moving a note a Surat Jalan Sementara is linked to; a standalone note may change customer', async () => {
    await inWorld(async (tx, w) => {
      const note = await createTemporaryNoteInTx(tx, {
        date: DAY, partyId: w.customer.id, items: [{ inventoryItemId: w.item.id, quantity: 50, unit: 'kg' }],
      } as Parameters<typeof createTemporaryNoteInTx>[1], w.userId);
      const linked = await deliver(tx, w, DAY, [{ qty: 50 }]);
      await tx.$executeRaw`UPDATE temporary_delivery_notes SET status = 'Linked', delivery_order_id = ${linked.id}, linked_at = now() WHERE id = ${note!.id}`;
      const refused = await putEdit(w, linked.id, { partyId: w.otherCustomer.id, lines: [{ qty: 50 }] });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe(DELIVERY_ORDER_CUSTOMER_LOCKED);

      const standalone = await deliver(tx, w, DAY, [{ qty: 20 }]);
      const moved = await putEdit(w, standalone.id, { partyId: w.otherCustomer.id, lines: [{ qty: 20 }] });
      expect(moved.status).toBe(200);
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: standalone.id } })).partyId).toBe(w.otherCustomer.id);
    });
  });

  it('keeps delivered 1.000 and 100 on two rice lines of one Sales Order, and 1.000 and 90 after a lower quantity', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 1_000 }, { qty: 100 }]);
      const [big, small] = so.items;
      const doc = await generateDo(w, so);
      expect(await delivered(tx, so.id)).toEqual(['1000.000', '100.000']);

      const same = await putEdit(w, doc.id, { lines: [{ qty: 1_000, salesOrderItemId: big!.id }, { qty: 100, salesOrderItemId: small!.id }] });
      expect(same.status).toBe(200);
      expect(await delivered(tx, so.id)).toEqual(['1000.000', '100.000']);
      expect(await links(tx, doc.id)).toEqual([['1000.000', big!.id], ['100.000', small!.id]]);

      const lower = await putEdit(w, doc.id, { lines: [{ qty: 1_000, salesOrderItemId: big!.id }, { qty: 90, salesOrderItemId: small!.id }] });
      expect(lower.status).toBe(200);
      expect(await delivered(tx, so.id)).toEqual(['1000.000', '90.000']);
      expect((await tx.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status).toBe('PartiallyDelivered');
    });
  });

  it('refuses an edit without salesOrderItemId when the Sales Order has two lines of the item, nothing changes', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 1_000 }, { qty: 100 }]);
      const doc = await generateDo(w, so);
      const before = await links(tx, doc.id);
      const res = await putEdit(w, doc.id, { lines: [{ qty: 1_000 }, { qty: 100 }] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_ORDER_SO_LINE_AMBIGUOUS);
      // The note still holds its links, so the caller only has to send them: no advice to cancel.
      expect(res.body.error).toContain('Pilih baris Sales Order untuk baris surat jalan ini');
      expect(await delivered(tx, so.id)).toEqual(['1000.000', '100.000']);
      expect(await links(tx, doc.id)).toEqual(before);
    });
  });

  it('refuses a legacy note whose rice lines lost their links; cancel and re-create, as the message says, gives them back', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 1_000 }, { qty: 100 }]);
      const doc = await generateDo(w, so);
      // The old edit relink left both lines unlinked (S-43); the modal then sends no link.
      await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: doc.id }, data: { salesOrderItemId: null } });
      const res = await putEdit(w, doc.id, { lines: [{ qty: 1_000 }, { qty: 90 }] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_ORDER_SO_LINE_AMBIGUOUS);
      expect(res.body.error).toContain('Batalkan surat jalan ini lalu buat ulang dari Sales Order');
      expect(await links(tx, doc.id)).toEqual([['1000.000', null], ['100.000', null]]);

      const cancelled = await callRoute(deliveryOrdersRouter, 'post', '/:id/cancel', { params: { id: doc.id }, ...w.editor, body: { reason: 'Tautan baris hilang' } });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await delivered(tx, so.id)).toEqual(['0.000', '0.000']);
      const again = await generateDo(w, so);
      expect(await links(tx, again.id)).toEqual([['1000.000', so.items[0]!.id], ['100.000', so.items[1]!.id]]);
      expect(await delivered(tx, so.id)).toEqual(['1000.000', '100.000']);
    });
  });

  it('refuses an item new to a linked note without advising to cancel it; a second note for that line is the way out', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 1_000 }, { qty: 100 }, { qty: 40, itemId: w.otherItem.id, name: w.otherItem.name }]);
      const corn = so.items[2]!;
      const doc = await generateDo(w, { ...so, items: [corn] });
      const res = await putEdit(w, doc.id, {
        lines: [{ qty: 40, itemId: w.otherItem.id, name: w.otherItem.name, salesOrderItemId: corn.id }, { qty: 100 }],
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_ORDER_SO_LINE_AMBIGUOUS);
      expect(res.body.error).toContain('Pilih baris Sales Order untuk baris surat jalan ini, atau buat surat jalan lain dari Sales Order');
      expect(res.body.error).not.toContain('Batalkan');
      expect(await links(tx, doc.id)).toEqual([['40.000', corn.id]]);

      const second = await generateDo(w, { ...so, items: [so.items[1]!] });
      expect(await links(tx, second.id)).toEqual([['100.000', so.items[1]!.id]]);
      expect(await delivered(tx, so.id)).toEqual(['0.000', '100.000', '40.000']);
    });
  });

  it('advises cancelling a note that holds a linked and an unlinked line of the item', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 1_000 }, { qty: 100 }]);
      const doc = await generateDo(w, so);
      await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: doc.id, quantity: 100 }, data: { salesOrderItemId: null } });
      const res = await putEdit(w, doc.id, { lines: [{ qty: 1_000, salesOrderItemId: so.items[0]!.id }, { qty: 100 }] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_ORDER_SO_LINE_AMBIGUOUS);
      expect(res.body.error).toContain('Batalkan surat jalan ini lalu buat ulang dari Sales Order');
    });
  });

  it('links a line without salesOrderItemId when the Sales Order has exactly one line of the item; another item stays unlinked', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 300 }]);
      const doc = await generateDo(w, so);
      const res = await putEdit(w, doc.id, {
        lines: [{ qty: 250 }, { qty: 10, itemId: w.otherItem.id, name: w.otherItem.name }],
      });
      expect(res.status).toBe(200);
      expect(await links(tx, doc.id)).toEqual([['250.000', so.items[0]!.id], ['10.000', null]]);
      expect(await delivered(tx, so.id)).toEqual(['250.000']);
    });
  });

  it('refuses a salesOrderItemId of another Sales Order, of another item, or on a note without a Sales Order', async () => {
    await inWorld(async (tx, w) => {
      const so = await salesOrder(tx, w, [{ qty: 200 }, { qty: 5, itemId: w.otherItem.id, name: w.otherItem.name }]);
      const elsewhere = await salesOrder(tx, w, [{ qty: 200 }]);
      const doc = await generateDo(w, { ...so, items: [so.items[0]!] });

      const foreign = await putEdit(w, doc.id, { lines: [{ qty: 200, salesOrderItemId: elsewhere.items[0]!.id }] });
      expect(foreign.status).toBe(400);
      expect(foreign.body.code).toBe(DELIVERY_ORDER_SO_LINE_INVALID);

      const corn = so.items.find((it) => it.inventoryItemId === w.otherItem.id)!;
      const wrongItem = await putEdit(w, doc.id, { lines: [{ qty: 200, salesOrderItemId: corn.id }] });
      expect(wrongItem.status).toBe(400);
      expect(wrongItem.body.code).toBe(DELIVERY_ORDER_SO_LINE_INVALID);
      expect(await delivered(tx, so.id)).toEqual(['200.000', '0.000']);

      const standalone = await deliver(tx, w, DAY, [{ qty: 20 }]);
      const onStandalone = await putEdit(w, standalone.id, { lines: [{ qty: 20, salesOrderItemId: so.items[0]!.id }] });
      expect(onStandalone.status).toBe(400);
      expect(onStandalone.body.code).toBe(DELIVERY_ORDER_SO_LINE_INVALID);

      const created = await callRoute(deliveryOrdersRouter, 'post', '/', {
        userId: w.userId,
        body: {
          date: DAY, partyId: w.customer.id,
          items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 5, unit: 'kg', salesOrderItemId: so.items[0]!.id }],
        },
      });
      expect(created.status).toBe(400);
      expect(created.body.code).toBe(DELIVERY_ORDER_SO_LINE_INVALID);
      expect(await delivered(tx, so.id)).toEqual(['200.000', '0.000']);
    });
  });
});
