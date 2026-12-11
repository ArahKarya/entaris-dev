/**
 * Integration test: an invoice bills each Surat Jalan it touches whole (E3-R13, E4-R4, plan step 8
 * PR-8.S1, option A of owner decision #1, services/deliveryOrderBilling.ts).
 *
 * Rollback transaction (fixtures of helpers/salesFlowFixture.ts, fiscal year 2314):
 * - note of beras + bekatul, invoice of beras only: 400 DELIVERY_BILLING_INCOMPLETE, the note stays
 *   unbilled (also through POST /sales/invoices);
 * - 900 kg billed from a note of 1.000 kg, and 9 t from 10 t: 400 DELIVERY_BILLING_LINE_MISMATCH;
 * - a note of beras, menir switched off before billing, and a sack (non-inventory, rate 0) billed
 *   whole: COGS of menir 4.000.000 stays, unit_cost_loaded from the note's movement, the note is
 *   Invoiced;
 * - a note of Customer A billed on an invoice of Customer B: 400 DELIVERY_BILLING_CUSTOMER_MISMATCH;
 * - invoice dated before the note: 400 DELIVERY_BILLING_DATE_BEFORE_NOTE;
 * - another warehouse, one line twice, an inventory line without the note's movement: 400; lines
 *   without warehouse and unit take the note's;
 * - a note made from a legacy direct-sale invoice (`/from-invoice`): cancelling the invoice cancels
 *   the note with it (S-30), also when its line matches no movement, its Surat Jalan Sementara is
 *   Open again, and it cannot be billed again; a normal note goes back to unbilled;
 * - a non-inventory note billed before PR-8.S1 (invoice line linked, note not): the cancel drops
 *   the link and the note is billed again.
 * Every stock scenario ends with assertLedgerInvariant.
 *
 * Committed fixtures (same year, deleted after; pattern of deliveryInvoiceLocks): an invoice cancel
 * and an invoice submit of another note at once, either first, both go through without a deadlock;
 * `/from-invoice` and the cancel of that legacy invoice at once: either the cancel waits and cancels
 * the new note with the invoice (S-30), or the cancel commits first and the note is refused.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  /** Set: route transactions run in this rollback transaction (savepoint per route). */
  tx: null as Tx | null,
  /** Runs once, at the end of the next committed route transaction, before it commits. */
  beforeCommit: null as null | (() => Promise<void>),
  today: null as string | null,
  seq: 0,
}));

const inSavepoint = vi.hoisted(() => async <T,>(tx: Tx, fn: (t: Tx) => Promise<T>): Promise<T> => {
  const name = `do_billing_${++state.seq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  try {
    const result = await fn(tx);
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (e) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    throw e;
  }
});

vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const tx = state.tx;
      if (tx) {
        if (key !== '$transaction') return (tx as unknown as Record<string, unknown>)[key];
        return async (fn: (t: Tx) => Promise<unknown>) => inSavepoint(tx, fn);
      }
      const client = state.client;
      if (!client) throw new Error('deliveryBillingCoverage test: no client');
      if (key === '$transaction') {
        return (fn: (t: Tx) => Promise<unknown>, opts?: { timeout?: number }) =>
          client.$transaction(async (t) => {
            const result = await fn(t as Tx);
            const hook = state.beforeCommit;
            state.beforeCommit = null;
            if (hook) await hook();
            return result;
          }, opts);
      }
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));
// "Today" of a cancel's value true-up journal: the fixture day when set.
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import salesRouter from '../../routes/sales';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import { submitSalesInvoiceInTx, type SubmitSalesInvoiceInput } from '../../services/salesInvoiceSubmit';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { createTemporaryNoteInTx, getTemporaryNote, linkTemporaryNoteToExistingDoInTx } from '../../services/temporaryDeliveryNote';
import {
  DELIVERY_BILLING_CUSTOMER_MISMATCH, DELIVERY_BILLING_DATE_BEFORE_NOTE, DELIVERY_BILLING_INCOMPLETE,
  DELIVERY_BILLING_LINE_MISMATCH, DELIVERY_BILLING_NO_MOVEMENT,
} from '../../services/deliveryOrderBilling';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import {
  addItem, billLinesOf, bookOf, createSalesFlowWorld, deliverLines, legacyDirectSaleWithNote, type SalesFlowWorld,
} from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const Y = 2314;
const DAY = `${Y}-03-10`;
const LATER = `${Y}-03-20`;
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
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
      state.today = LATER;
      systemAccounts.invalidateCache();
      try {
        const base = await createSalesFlowWorld(tx, Y);
        const w: World = { ...base, items: [base.item.id] };
        await fn(tx, w);
        await assertLedgerInvariant(tx, w.items, { warehouses: true });
      } finally {
        state.tx = null;
        state.today = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** `qty` of a fresh item at `avg` in warehouse A, on the world's leaf inventory account. */
async function stocked(tx: Tx, w: World, label: string, qty: number, avg: number) {
  const it = await addItem(tx, label, w.accounts.inventory.id);
  await seedStock(tx, { itemId: it.id, warehouseId: w.warehouseA.id, qty, avg, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
  w.items.push(it.id);
  return it;
}

async function stockedWorldItem(tx: Tx, w: World, qty: number, avg: number) {
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty, avg, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
  return w.item;
}

function invoice(tx: Tx, w: World, items: SubmitSalesInvoiceInput['items'], opts: { day?: string; partyId?: string } = {}) {
  return submitSalesInvoiceInTx(tx, { date: opts.day ?? LATER, partyId: opts.partyId ?? w.customer.id, items }, w.userId);
}

/** The refusal of `fn` inside a savepoint of the test transaction (no partial writes stay). */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; status?: number; message: string }> {
  try {
    await inSavepoint(tx, fn);
  } catch (e) {
    const err = e as { code?: string; status?: number; message: string };
    return { code: err.code, status: err.status, message: err.message };
  }
  throw new Error('expected a refusal');
}

async function cogsJournal(tx: Tx, invoiceNumber: string) {
  const je = await tx.journalEntry.findFirstOrThrow({ where: { entryNumber: `JV-COGS-${invoiceNumber}` }, include: { items: true } });
  const debit = je.items.reduce((s, i) => s + Number(i.debit), 0);
  return { status: je.status, debit: debit.toFixed(2) };
}

d('an invoice bills each Surat Jalan whole (rollback)', () => {
  it('note of beras + bekatul, invoice of beras only: 400 DELIVERY_BILLING_INCOMPLETE and the note stays unbilled', async () => {
    await inWorld(async (tx, w) => {
      const beras = await stockedWorldItem(tx, w, 1_000, 10_000);
      const bekatul = await stocked(tx, w, 'Bekatul', 500, 3_000);
      const note = await deliverLines(tx, w, DAY, [
        { itemId: beras.id, name: beras.name, qty: 600 },
        { itemId: bekatul.id, name: bekatul.name, qty: 200 },
      ]);
      const berasOnly = billLinesOf(note, 12_000).filter((l) => l.inventoryItemId === beras.id);

      const r = await refusal(tx, () => invoice(tx, w, berasOnly));
      expect(r).toMatchObject({ code: DELIVERY_BILLING_INCOMPLETE, status: 400 });
      expect(r.message).toContain(bekatul.name);

      const route = await callRoute(salesRouter, 'post', '/', {
        body: { date: LATER, partyId: w.customer.id, items: berasOnly }, userId: w.userId, role: 'Admin',
      });
      expect(route.status, JSON.stringify(route.body)).toBe(400);
      expect(route.body.code).toBe(DELIVERY_BILLING_INCOMPLETE);

      expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({ status: 'Submitted', invoiceId: null });
      expect(await tx.salesInvoice.count({ where: { fiscalYearId: w.fyId } })).toBe(0);
    });
  });

  it('900 kg billed from a note of 1.000 kg, and 9 t from 10 t: 400 DELIVERY_BILLING_LINE_MISMATCH', async () => {
    await inWorld(async (tx, w) => {
      const beras = await stockedWorldItem(tx, w, 20_000, 10_000);
      for (const [delivered, billed] of [[1_000, 900], [10_000, 9_000]] as const) {
        const note = await deliverLines(tx, w, DAY, [{ itemId: beras.id, name: beras.name, qty: delivered }]);
        const lines = billLinesOf(note, 12_000).map((l) => ({ ...l, quantity: billed }));
        const r = await refusal(tx, () => invoice(tx, w, lines));
        expect(r).toMatchObject({ code: DELIVERY_BILLING_LINE_MISMATCH, status: 400 });
        expect(r.message).toContain('Qty');
        expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBeNull();
      }
      // The note is billed as delivered.
      expect(await bookOf(tx, beras.id)).toEqual({ stock: '9000.000', value: '90000000.00', average: '10000.000000' });
    });
  });

  it('beras + menir switched off before billing + a sack billed whole: COGS 4.000.000 of menir stays, unit_cost_loaded set, note Invoiced', async () => {
    await inWorld(async (tx, w) => {
      const beras = await stockedWorldItem(tx, w, 1_000, 10_000);
      const menir = await stocked(tx, w, 'Menir', 1_000, 10_000);
      const note = await deliverLines(tx, w, DAY, [
        { itemId: beras.id, name: beras.name, qty: 300 },
        { itemId: menir.id, name: menir.name, qty: 400 },
        { itemId: null, name: 'Karung 50 kg', qty: 14, unit: 'pcs' },
      ]);
      await tx.inventoryItem.update({ where: { id: menir.id }, data: { isActive: false } });

      const lines = billLinesOf(note, 12_000).map((l) => (l.inventoryItemId ? l : { ...l, rate: 0 }));
      const inv = await invoice(tx, w, lines);

      expect(await cogsJournal(tx, inv.invoiceNumber)).toEqual({ status: 'Submitted', debit: '7000000.00' });
      const byName = new Map(inv.items.map((l) => [l.itemName, l]));
      expect(byName.get(menir.name)!.unitCostLoaded!.toFixed(6)).toBe('10000.000000');
      expect(byName.get(beras.name)!.unitCostLoaded!.toFixed(6)).toBe('10000.000000');
      expect(byName.get('Karung 50 kg')!.unitCostLoaded).toBeNull();
      expect(byName.get('Karung 50 kg')!.deliveryOrderItemId).not.toBeNull();
      const menirOut = await tx.stockMovement.findUniqueOrThrow({
        where: { id: note.items.find((l) => l.inventoryItemId === menir.id)!.stockMovementId! },
      });
      expect(menirOut.valueDelta.toFixed(2)).toBe('-4000000.00');
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBe(inv.id);
    });
  });

  it('a note of non-inventory lines only is linked to its invoice', async () => {
    await inWorld(async (tx, w) => {
      const note = await deliverLines(tx, w, DAY, [{ itemId: null, name: 'Karung 50 kg', qty: 20, unit: 'pcs' }]);
      const inv = await invoice(tx, w, billLinesOf(note, 2_000));
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBe(inv.id);
      expect(await tx.journalEntry.count({ where: { entryNumber: `JV-COGS-${inv.invoiceNumber}` } })).toBe(0);
    });
  });

  it('a note of Customer A on an invoice of Customer B: 400 DELIVERY_BILLING_CUSTOMER_MISMATCH', async () => {
    await inWorld(async (tx, w) => {
      const beras = await stockedWorldItem(tx, w, 1_000, 10_000);
      const customerB = await tx.party.create({ data: { name: `IT-S1 Customer B ${tag()}`, partyType: 'Customer', isActive: true } });
      const note = await deliverLines(tx, w, DAY, [{ itemId: beras.id, name: beras.name, qty: 100 }]);
      const r = await refusal(tx, () => invoice(tx, w, billLinesOf(note, 12_000), { partyId: customerB.id }));
      expect(r).toMatchObject({ code: DELIVERY_BILLING_CUSTOMER_MISMATCH, status: 400 });
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBeNull();
    });
  });

  it('an invoice dated before its note: 400 DELIVERY_BILLING_DATE_BEFORE_NOTE; the same day is allowed', async () => {
    await inWorld(async (tx, w) => {
      const beras = await stockedWorldItem(tx, w, 1_000, 10_000);
      const note = await deliverLines(tx, w, LATER, [{ itemId: beras.id, name: beras.name, qty: 100 }]);
      const r = await refusal(tx, () => invoice(tx, w, billLinesOf(note, 12_000), { day: DAY }));
      expect(r).toMatchObject({ code: DELIVERY_BILLING_DATE_BEFORE_NOTE, status: 400 });
      const inv = await invoice(tx, w, billLinesOf(note, 12_000), { day: LATER });
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBe(inv.id);
    });
  });

  it('another warehouse, one line twice, a line without the note\'s movement: 400; warehouse and unit left out come from the note', async () => {
    await inWorld(async (tx, w) => {
      const beras = await stockedWorldItem(tx, w, 1_000, 10_000);
      const note = await deliverLines(tx, w, DAY, [{ itemId: beras.id, name: beras.name, qty: 100 }]);
      const [line] = billLinesOf(note, 12_000);

      const otherWarehouse = await refusal(tx, () => invoice(tx, w, [{ ...line, warehouseId: w.warehouseB.id }]));
      expect(otherWarehouse).toMatchObject({ code: DELIVERY_BILLING_LINE_MISMATCH, status: 400 });
      expect(otherWarehouse.message).toContain('Gudang');
      const twice = await refusal(tx, () => invoice(tx, w, [line, line]));
      expect(twice).toMatchObject({ code: DELIVERY_BILLING_LINE_MISMATCH, status: 400 });

      const detached = await deliverLines(tx, w, DAY, [{ itemId: beras.id, name: beras.name, qty: 50 }]);
      await tx.deliveryOrderItem.update({ where: { id: detached.items[0]!.id }, data: { stockMovementId: null } });
      const noMovement = await refusal(tx, () => invoice(tx, w, billLinesOf(detached, 12_000)));
      expect(noMovement).toMatchObject({ code: DELIVERY_BILLING_NO_MOVEMENT, status: 400 });
      // The detached Out stays in the book; give it back to the note so the ledger stays whole.
      await tx.deliveryOrderItem.update({ where: { id: detached.items[0]!.id }, data: { stockMovementId: detached.items[0]!.stockMovementId } });

      const inv = await invoice(tx, w, [{ ...line, warehouseId: null, unit: undefined }]);
      expect(inv.items[0]).toMatchObject({ warehouseId: w.warehouseA.id, unit: 'kg' });
      expect(await cogsJournal(tx, inv.invoiceNumber)).toEqual({ status: 'Submitted', debit: '1000000.00' });
    });
  });

  it('cancelling a legacy direct-sale invoice cancels the note made from it (S-30); a normal note goes back to unbilled', async () => {
    await inWorld(async (tx, w) => {
      await stockedWorldItem(tx, w, 1_000, 10_000);
      const legacy = await legacyDirectSaleWithNote(tx, w, { day: DAY, qty: 200, rate: 12_000 });
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '800.000', value: '8000000.00', average: '10000.000000' });
      const fromInvoice = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: legacy.deliveryOrderId }, include: { items: true } });
      expect(fromInvoice.invoiceId).toBe(legacy.invoiceId);
      // A Surat Jalan Sementara linked to the note afterwards.
      const temporary = await createTemporaryNoteInTx(tx, {
        date: DAY, partyId: w.customer.id, items: [{ inventoryItemId: w.item.id, quantity: 200, unit: 'kg' }],
      }, w.userId);
      await linkTemporaryNoteToExistingDoInTx(tx, temporary!.id, legacy.deliveryOrderId);
      expect(await getTemporaryNote(tx, temporary!.id)).toMatchObject({ status: 'Linked', deliveryOrderId: legacy.deliveryOrderId });

      await cancelSalesInvoiceInTx(tx, legacy.invoiceId, { cancelledById: w.userId, cancelReason: null });
      // Open again, as the note's own cancel leaves it.
      expect(await getTemporaryNote(tx, temporary!.id)).toMatchObject({ status: 'Open', deliveryOrderId: null });
      // The invoice's Out is reversed; the note is cancelled with it and keeps its links.
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '1000.000', value: '10000000.00', average: '10000.000000' });
      expect((await tx.stockMovement.findUniqueOrThrow({ where: { id: legacy.movementId } })).isCancelled).toBe(true);
      expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: legacy.deliveryOrderId } }))
        .toMatchObject({ status: 'Cancelled', invoiceId: legacy.invoiceId });
      expect((await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: legacy.invoiceId } })).deliveryOrderItemId)
        .toBe(fromInvoice.items[0]!.id);

      // It cannot be billed again (the goods are back in stock, its movement is cancelled).
      const rebill = await refusal(tx, () => invoice(tx, w, billLinesOf(fromInvoice, 12_000)));
      expect(rebill.status).toBe(400);
      expect(rebill.message).toMatch(/^Surat Jalan .+ sudah dibatalkan dan tidak bisa di-invoice\.$/);

      // A note billed the normal way is released by the cancel and billed again whole.
      const note = await deliverLines(tx, w, DAY, [{ itemId: w.item.id, name: w.item.name, qty: 100 }]);
      const first = await invoice(tx, w, billLinesOf(note, 12_000));
      await cancelSalesInvoiceInTx(tx, first.id, { cancelledById: w.userId, cancelReason: null });
      expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({ status: 'Submitted', invoiceId: null });
      const again = await invoice(tx, w, billLinesOf(note, 13_000));
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBe(again.id);
      expect(await cogsJournal(tx, again.invoiceNumber)).toEqual({ status: 'Submitted', debit: '1000000.00' });
    });
  });

  it('a note from a legacy invoice whose line matches no movement (qty revised) is cancelled with the invoice too', async () => {
    await inWorld(async (tx, w) => {
      await stockedWorldItem(tx, w, 1_000, 10_000);
      const legacy = await legacyDirectSaleWithNote(tx, w, { day: DAY, qty: 100, billedQty: 90, rate: 12_000 });
      const fromInvoice = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: legacy.deliveryOrderId }, include: { items: true } });
      expect(fromInvoice.items.map((l) => l.stockMovementId)).toEqual([null]);

      await cancelSalesInvoiceInTx(tx, legacy.invoiceId, { cancelledById: w.userId, cancelReason: null });
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '1000.000', value: '10000000.00', average: '10000.000000' });
      expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: legacy.deliveryOrderId } }))
        .toMatchObject({ status: 'Cancelled', invoiceId: legacy.invoiceId });
      const rebill = await refusal(tx, () => invoice(tx, w, billLinesOf(fromInvoice, 12_000)));
      expect(rebill.message).toMatch(/^Surat Jalan .+ sudah dibatalkan dan tidak bisa di-invoice\.$/);
    });
  });

  it('a non-inventory note billed before PR-8.S1 without its link is billable again after the invoice is cancelled', async () => {
    await inWorld(async (tx, w) => {
      const note = await deliverLines(tx, w, DAY, [{ itemId: null, name: 'Karung 50 kg', qty: 50, unit: 'pcs' }]);
      const old = await invoice(tx, w, billLinesOf(note, 1_000));
      // The old submit linked the invoice line but not the note of non-inventory lines.
      await tx.deliveryOrder.update({ where: { id: note.id }, data: { invoiceId: null, invoicedAt: null } });

      await cancelSalesInvoiceInTx(tx, old.id, { cancelledById: w.userId, cancelReason: null });
      expect((await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: old.id } })).deliveryOrderItemId).toBeNull();
      expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({ status: 'Submitted', invoiceId: null });

      const again = await invoice(tx, w, billLinesOf(note, 1_000));
      expect((await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).invoiceId).toBe(again.id);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Committed race: cancel of one invoice against submit of an invoice of another note.

/** Why the committed races cannot run here, or null: the invoice resolves COGS as a postable account. */
async function cogsUnpostable(): Promise<string | null> {
  const mapping = await prisma.systemAccountMapping.findFirst({
    where: { role: 'COGS' },
    orderBy: { sortOrder: 'asc' },
    select: { account: { select: { accountNumber: true, isGroup: true, isActive: true } } },
  });
  if (!mapping) return 'COGS is not mapped';
  if (mapping.account.isGroup || !mapping.account.isActive) {
    return `COGS is mapped to ${mapping.account.accountNumber}, a group or inactive account (the CI seed maps it to 5.1)`;
  }
  return null;
}

/** Committed fixture: Customer, warehouse, an item at average 0 (no amounts), an actor with doc.cancel. */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const fy = await createFiscalYear(db, { year: Y });
  const warehouse = await db.warehouse.create({ data: { code: `IT-S1-${tag()}`, name: `Gudang uji S1 ${tag()}` } });
  const customer = await db.party.create({ data: { name: `IT-S1 Customer ${tag()}`, partyType: 'Customer', isActive: true } });
  const beras = await db.inventoryItem.create({ data: { code: `IT-S1-${tag()}`, name: `Uji S1 beras ${tag()}`, unit: 'kg', isActive: true } });
  const actor = await createCapUser(db, ['doc.cancel']);
  await seedStock(db, { itemId: beras.id, warehouseId: warehouse.id, qty: 1_000, avg: 0, date: DAY, fiscalYearId: fy.id, userId: actor.userId });
  const as = { userId: actor.userId, role: actor.role };

  const delivered = async (qty: number) => {
    const r = await callRoute(deliveryOrdersRouter, 'post', '/', {
      body: { date: DAY, partyId: customer.id, items: [{ inventoryItemId: beras.id, warehouseId: warehouse.id, itemName: beras.name, quantity: qty, unit: 'kg' }] },
      ...as,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const postInvoice = async (deliveryOrderId: string): Promise<RouteResult> => {
    const lines = await prisma.deliveryOrderItem.findMany({ where: { deliveryOrderId } });
    return callRoute(salesRouter, 'post', '/', {
      body: { date: LATER, partyId: customer.id, items: billLinesOf({ items: lines }, 0) },
      ...as,
    });
  };
  const cancelInvoice = (id: string) => callRoute(salesRouter, 'post', '/:id/cancel', { params: { id }, body: {}, ...as });

  const cleanup = async () => {
    state.beforeCommit = null;
    const fiscalYearId = fy.id;
    await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: { fiscalYearId } } });
    await prisma.salesInvoice.deleteMany({ where: { fiscalYearId } });
    await prisma.deliveryOrderItem.deleteMany({ where: { deliveryOrder: { fiscalYearId } } });
    await prisma.deliveryOrder.deleteMany({ where: { fiscalYearId } });
    await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId } });
    await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId } } });
    await prisma.journalEntry.deleteMany({ where: { fiscalYearId } });
    await prisma.stockMovement.deleteMany({ where: { fiscalYearId } });
    await prisma.inventoryStock.deleteMany({ where: { itemId: beras.id } });
    await prisma.inventoryItem.delete({ where: { id: beras.id } });
    await prisma.warehouse.delete({ where: { id: warehouse.id } });
    await prisma.party.delete({ where: { id: customer.id } });
    await prisma.fiscalYear.delete({ where: { id: fiscalYearId } });
    await prisma.user.delete({ where: { id: actor.userId } });
    await prisma.role.delete({ where: { key: actor.role } });
    invalidatePermissionCache();
  };
  /** A legacy direct-sale invoice of `qty` beras with its own Out movement (no journal, average 0). */
  const legacyInvoice = async (qty: number) => prisma.$transaction(async (tx) => {
    const sales = await systemAccounts.getAccount('SALES');
    const date = new Date(DAY);
    const inv = await tx.salesInvoice.create({
      data: {
        invoiceNumber: `SI-LEGACY-S1-${tag()}`, date, partyId: customer.id, grandTotal: 0, outstanding: 0,
        status: 'Submitted', fiscalYearId: fy.id, createdBy: actor.userId, submittedAt: date,
        items: {
          create: [{
            itemName: beras.name, itemType: 'product', inventoryItemId: beras.id, warehouseId: warehouse.id,
            quantity: qty, unit: 'kg', rate: 0, amount: 0, accountId: sales.id,
          }],
        },
      },
    });
    await postOutbound(tx, {
      itemId: beras.id, warehouseId: warehouse.id, movementType: 'Out', quantity: qty, date, fiscalYearId: fy.id,
      createdById: actor.userId, referenceType: 'SalesInvoice', referenceId: inv.id, referenceNumber: inv.invoiceNumber,
    });
    return inv.id;
  });
  const noteFromInvoice = (invoiceId: string) =>
    callRoute(deliveryOrdersRouter, 'post', '/from-invoice/:invoiceId', { params: { invoiceId }, body: { date: DAY }, ...as });

  return { db, beras, delivered, postInvoice, cancelInvoice, legacyInvoice, noteFromInvoice, cleanup };
}

/** Starts `p` and reports whether it settled within `ms`; the racing request must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/** Runs `first` up to its commit, starts `second`, checks that it waits, then lets both finish. */
async function race(first: () => Promise<RouteResult>, second: () => Promise<RouteResult>) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const atCommit = new Promise<void>((r) => { reached = r; });
  state.beforeCommit = async () => { reached(); await held; };
  const a = first();
  await atCommit;
  const b = second();
  expect(await stillPending(b)).toBe(true);
  release();
  return Promise.all([a, b]);
}

d('invoice cancel against an invoice submit of another note (committed fixtures)', () => {
  for (const cancelFirst of [true, false]) {
    it(`${cancelFirst ? 'cancel first' : 'submit first'}: both go through, no deadlock`, async (ctx) => {
      const skip = await cogsUnpostable();
      if (skip) return ctx.skip(skip);
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const f = await committedSetup();
      try {
        const doA = await f.delivered(300);
        const doB = await f.delivered(200);
        const invA = await f.postInvoice(doA);
        expect(invA.status, JSON.stringify(invA.body)).toBe(201);

        const cancel = () => f.cancelInvoice(invA.body.id);
        const submit = () => f.postInvoice(doB);
        const [c, s] = cancelFirst ? await race(cancel, submit) : (await race(submit, cancel)).reverse();
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        expect(s.status, JSON.stringify(s.body)).toBe(201);

        expect(await prisma.deliveryOrder.findUniqueOrThrow({ where: { id: doA } })).toMatchObject({ status: 'Submitted', invoiceId: null });
        expect((await prisma.deliveryOrder.findUniqueOrThrow({ where: { id: doB } })).invoiceId).toBe(s.body.id);
        await assertLedgerInvariant(f.db, [f.beras.id], { warehouses: true });
      } finally {
        await f.cleanup();
      }
    });
  }
});

d('a note made from a legacy invoice against the cancel of that invoice (committed fixtures)', () => {
  for (const noteFirst of [true, false]) {
    it(`${noteFirst ? 'note first: the cancel waits and cancels the note with the invoice' : 'cancel first: the note is refused'}`, async () => {
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const f = await committedSetup();
      try {
        const invoiceId = await f.legacyInvoice(200);
        const cancel = () => f.cancelInvoice(invoiceId);
        const note = () => f.noteFromInvoice(invoiceId);
        const [n, c] = noteFirst ? await race(note, cancel) : (await race(cancel, note)).reverse();
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        const notes = await prisma.deliveryOrder.findMany({ where: { invoiceId } });
        if (noteFirst) {
          expect(n.status, JSON.stringify(n.body)).toBe(201);
          expect(notes.map((x) => ({ id: x.id, status: x.status }))).toEqual([{ id: n.body.id, status: 'Cancelled' }]);
        } else {
          expect(n.status, JSON.stringify(n.body)).toBe(400);
          expect(n.body.error).toMatch(/^Invoice .+ sudah dibatalkan\.$/);
          expect(notes).toEqual([]);
        }
        expect(await bookOf(f.db, f.beras.id)).toMatchObject({ stock: '1000.000' });
        await assertLedgerInvariant(f.db, [f.beras.id], { warehouses: true });
      } finally {
        await f.cleanup();
      }
    });
  }
});
