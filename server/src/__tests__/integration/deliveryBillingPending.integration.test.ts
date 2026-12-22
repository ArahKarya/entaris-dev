/**
 * Integration test: the other side of delivery billing (E4-R4, plan step 8 PR-8.S2, option A of
 * owner decision #1, decision #8).
 *
 * Rollback transaction (fixtures of helpers/salesFlowFixture.ts, fiscal year 2315):
 * - `GET /delivery-orders/pending` lists only the Customer's Submitted, unbilled notes that an
 *   invoice can bill whole: every inventory line has the active Out movement the note itself
 *   posted. A line without a movement, or pointing at another note's, leaves its note out; a
 *   non-inventory line needs none. A listed note is billed whole from the lines the list returns;
 * - `POST /delivery-orders/from-invoice/:invoiceId` is only for an old direct-sale invoice with an
 *   active Out movement of its own: one without it, or with a line billed from a note, is refused
 *   with DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE; an invoice billed from notes already has its note.
 * Every stock scenario ends with assertLedgerInvariant.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import { submitSalesInvoiceInTx, type SubmitSalesInvoiceInput } from '../../services/salesInvoiceSubmit';
import { DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE } from '../../services/deliveryOrderFromInvoice';
import { systemAccounts } from '../../services/systemAccounts';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import {
  addItem, billLinesOf, bookOf, createSalesFlowWorld, deliverLines, type SalesFlowWorld,
} from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const Y = 2315;
const DAY = `${Y}-04-08`;
const LATER = `${Y}-04-18`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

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
  /** Every item the scenario moved: assertLedgerInvariant runs on them at the end. */
  items: string[];
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        const base = await createSalesFlowWorld(tx, Y);
        const w: World = { ...base, items: [base.item.id] };
        await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 5_000, avg: 10_000, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
        await fn(tx, w);
        await assertLedgerInvariant(tx, w.items, { warehouses: true });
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

function invoice(tx: Tx, w: World, items: SubmitSalesInvoiceInput['items']) {
  return submitSalesInvoiceInTx(tx, { date: LATER, partyId: w.customer.id, items }, w.userId);
}

async function pending(w: World, partyId: string = w.customer.id) {
  const res = await callRoute(deliveryOrdersRouter, 'get', '/pending', { query: { partyId }, userId: w.userId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Array<{ id: string; items: Array<Record<string, unknown>> }>;
}

function fromInvoice(w: World, invoiceId: string) {
  return callRoute(deliveryOrdersRouter, 'post', '/from-invoice/:invoiceId', {
    params: { invoiceId }, body: { date: LATER }, userId: w.userId,
  });
}

/**
 * An old direct-sale invoice (before sales went through the Surat Jalan): a line of the world's
 * item, with the Out movement the invoice itself posted when `moved`; `billedLine` adds a line
 * linked to a note line the way the old submit left it (invoice line linked, note not).
 */
async function legacyInvoice(
  tx: Tx,
  w: World,
  input: { qty: number; rate: number; moved: boolean; billedLine?: { id: string; itemName: string; quantity: number; unit: string } },
) {
  const date = new Date(DAY);
  const sales = await systemAccounts.getAccount('SALES');
  const amount = new Decimal(input.qty).times(input.rate);
  const lines: Prisma.SalesInvoiceItemUncheckedCreateWithoutSalesInvoiceInput[] = [{
    itemName: w.item.name, itemType: 'product', inventoryItemId: w.item.id, warehouseId: w.warehouseA.id,
    quantity: input.qty, unit: 'kg', rate: input.rate, amount: amount.toNumber(), accountId: sales.id,
  }];
  if (input.billedLine) {
    lines.push({
      itemName: input.billedLine.itemName, itemType: 'product', quantity: input.billedLine.quantity, unit: input.billedLine.unit,
      rate: 0, amount: 0, accountId: sales.id, deliveryOrderItemId: input.billedLine.id,
    });
  }
  const inv = await tx.salesInvoice.create({
    data: {
      invoiceNumber: `SI-LEGACY-${tag()}`, date, partyId: w.customer.id, grandTotal: amount.toNumber(), outstanding: amount.toNumber(),
      status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId, submittedAt: date, items: { create: lines },
    },
  });
  if (input.moved) {
    await postOutbound(tx, {
      itemId: w.item.id, warehouseId: w.warehouseA.id, movementType: 'Out', quantity: input.qty, date, fiscalYearId: w.fyId,
      createdById: w.userId, referenceType: 'SalesInvoice', referenceId: inv.id, referenceNumber: inv.invoiceNumber,
      offsetAccountId: w.accounts.cogs.id,
    });
  }
  return inv;
}

d('GET /delivery-orders/pending lists only notes an invoice can bill whole (rollback)', () => {
  it('a note of beras + a sack is listed and billed whole from the listed lines', async () => {
    await inWorld(async (tx, w) => {
      const note = await deliverLines(tx, w, DAY, [
        { itemId: w.item.id, name: w.item.name, qty: 300 },
        { itemId: null, name: 'Karung 50 kg', qty: 6, unit: 'pcs' },
      ]);
      const listed = await pending(w);
      expect(listed.map((n) => n.id)).toEqual([note.id]);
      expect(listed[0]!.items).toHaveLength(2);
      // The movement is read to decide, not sent.
      for (const line of listed[0]!.items) expect(line).not.toHaveProperty('stockMovement');

      const inv = await invoice(tx, w, billLinesOf(listed[0] as unknown as Parameters<typeof billLinesOf>[0], 12_000));
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBe(inv.id);
      expect(await pending(w)).toEqual([]);
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '4700.000', value: '47000000.00', average: '10000.000000' });
    });
  });

  it('a note with an inventory line without its own active movement is left out; others stay listed', async () => {
    await inWorld(async (tx, w) => {
      const bekatul = await addItem(tx, 'Bekatul', w.accounts.inventory.id);
      await seedStock(tx, { itemId: bekatul.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 3_000, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
      w.items.push(bekatul.id);

      const good = await deliverLines(tx, w, DAY, [{ itemId: w.item.id, name: w.item.name, qty: 100 }]);
      const detached = await deliverLines(tx, w, DAY, [
        { itemId: w.item.id, name: w.item.name, qty: 50 },
        { itemId: bekatul.id, name: bekatul.name, qty: 40 },
      ]);
      const borrowed = await deliverLines(tx, w, DAY, [{ itemId: bekatul.id, name: bekatul.name, qty: 20 }]);
      const sacks = await deliverLines(tx, w, DAY, [{ itemId: null, name: 'Karung 50 kg', qty: 10, unit: 'pcs' }]);

      // A line that lost its movement, and one that points at another note's movement (the one the
      // first line lost: stock_movement_id is unique).
      const detachedLine = detached.items.find((l) => l.inventoryItemId === bekatul.id)!;
      const borrowedLine = borrowed.items[0]!;
      await tx.deliveryOrderItem.update({ where: { id: detachedLine.id }, data: { stockMovementId: null } });
      await tx.deliveryOrderItem.update({ where: { id: borrowedLine.id }, data: { stockMovementId: detachedLine.stockMovementId } });

      const listed = (await pending(w)).map((n) => n.id).sort();
      expect(listed).toEqual([good.id, sacks.id].sort());

      // Billing a left-out note is refused by the submit as well.
      await expect(invoice(tx, w, billLinesOf(detached, 12_000))).rejects.toMatchObject({ code: 'DELIVERY_BILLING_NO_MOVEMENT', status: 400 });

      // Put the movements back so the ledger stays whole.
      await tx.deliveryOrderItem.update({ where: { id: borrowedLine.id }, data: { stockMovementId: borrowedLine.stockMovementId } });
      await tx.deliveryOrderItem.update({ where: { id: detachedLine.id }, data: { stockMovementId: detachedLine.stockMovementId } });
      expect((await pending(w)).map((n) => n.id).sort()).toEqual([good.id, detached.id, borrowed.id, sacks.id].sort());
    });
  });

  it('billed, cancelled and other Customers\' notes are not listed; partyId is required', async () => {
    await inWorld(async (tx, w) => {
      const customerB = await tx.party.create({ data: { name: `IT-S2 Customer B ${tag()}`, partyType: 'Customer', isActive: true } });
      const billed = await deliverLines(tx, w, DAY, [{ itemId: w.item.id, name: w.item.name, qty: 100 }]);
      await invoice(tx, w, billLinesOf(billed, 12_000));
      const ofB = await deliverLines(tx, w, DAY, [{ itemId: w.item.id, name: w.item.name, qty: 70 }], customerB.id);
      const open = await deliverLines(tx, w, DAY, [{ itemId: w.item.id, name: w.item.name, qty: 30 }]);

      expect((await pending(w)).map((n) => n.id)).toEqual([open.id]);
      expect((await pending(w, customerB.id)).map((n) => n.id)).toEqual([ofB.id]);
      const missing = await callRoute(deliveryOrdersRouter, 'get', '/pending', { query: {}, userId: w.userId });
      expect(missing.status).toBe(400);
    });
  });
});

d('POST /delivery-orders/from-invoice is only for an old direct-sale invoice (rollback)', () => {
  it('an old direct sale with its own active Out movement gets its note, linked to that movement', async () => {
    await inWorld(async (tx, w) => {
      const inv = await legacyInvoice(tx, w, { qty: 200, rate: 12_000, moved: true });
      const res = await fromInvoice(w, inv.id);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const note = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: res.body.id }, include: { items: { include: { stockMovement: true } } } });
      expect(note).toMatchObject({ status: 'Submitted', invoiceId: inv.id });
      expect(note.items).toHaveLength(1);
      expect(note.items[0]!.stockMovement).toMatchObject({ referenceType: 'SalesInvoice', referenceId: inv.id, isCancelled: false });
      // The note moved no stock: only the invoice's 200 kg left.
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '4800.000', value: '48000000.00', average: '10000.000000' });
      // Already linked to its invoice: not billable again.
      expect(await pending(w)).toEqual([]);
    });
  });

  it('an invoice without an active Out movement of its own: 400 DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE, no note', async () => {
    await inWorld(async (tx, w) => {
      const inv = await legacyInvoice(tx, w, { qty: 200, rate: 12_000, moved: false });
      const res = await fromInvoice(w, inv.id);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE);
      expect(await tx.deliveryOrder.count({ where: { invoiceId: inv.id } })).toBe(0);
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '5000.000', value: '50000000.00', average: '10000.000000' });
    });
  });

  it('an old invoice with a line billed from a note: 400 DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE, the line keeps its link', async () => {
    await inWorld(async (tx, w) => {
      const sacks = await deliverLines(tx, w, DAY, [{ itemId: null, name: 'Karung 50 kg', qty: 4, unit: 'pcs' }]);
      const sackLine = sacks.items[0]!;
      const inv = await legacyInvoice(tx, w, {
        qty: 200, rate: 12_000, moved: true,
        billedLine: { id: sackLine.id, itemName: sackLine.itemName, quantity: Number(sackLine.quantity), unit: sackLine.unit },
      });
      const res = await fromInvoice(w, inv.id);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(DELIVERY_FROM_INVOICE_NOT_DIRECT_SALE);
      expect(await tx.deliveryOrder.count({ where: { invoiceId: inv.id } })).toBe(0);
      expect(await tx.salesInvoiceItem.count({ where: { salesInvoiceId: inv.id, deliveryOrderItemId: sackLine.id } })).toBe(1);
    });
  });

  it('an invoice billed from a note already has its note: 400, no second note', async () => {
    await inWorld(async (tx, w) => {
      const note = await deliverLines(tx, w, DAY, [{ itemId: w.item.id, name: w.item.name, qty: 100 }]);
      const inv = await invoice(tx, w, billLinesOf(note, 12_000));
      const res = await fromInvoice(w, inv.id);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(note.doNumber);
      expect(await tx.deliveryOrder.count({ where: { invoiceId: inv.id } })).toBe(1);
    });
  });
});
