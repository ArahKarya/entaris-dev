/**
 * Billing a Surat Jalan in parts (step 12 rule 28) and old notes and Invoices (rule 13).
 * Rollback transactions, fiscal years 2678 to 2681.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { expectBookInLedger, inCostWorld, refusalOf, type CostWorld } from '../helpers/deliveryCostWorld';
import { bookOf, deliver, glBalance, invoiceDelivery, legacyDirectSaleWithNote, receiveStock } from '../helpers/salesFlowFixture';
import { v425Invoice, v425Note } from '../helpers/v425SalesFixture';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { editDeliveryOrderInTx } from '../../services/deliveryOrderEdit';
import { DO_IN_USE, DO_ZERO_PRICE } from '../../services/deliveryOrderRules';
import { DO_COST_PENDING, ensureNoteCostInTx } from '../../services/deliveryCost';
import { openDeliveryQuantities } from '../../services/deliveryBillingSync';
import { DELIVERY_BILLING_NOT_BILLABLE, DELIVERY_BILLING_OLD_REST, DELIVERY_BILLING_OVER_REST } from '../../services/deliveryOrderBilling';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2678;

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

const inWorld = (fn: (tx: Tx, w: CostWorld) => Promise<void>) => inCostWorld(prisma, Y, fn, { nextYear: true });
const day = (date: Date) => date.toISOString().slice(0, 10);
const stock = (tx: Tx, w: CostWorld, qty: number, avg: number, on = `${Y}-03-01`) => receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty, avg, day: on });
const noteOf = (tx: Tx, id: string) => tx.deliveryOrder.findUniqueOrThrow({ where: { id }, include: { items: true, cogsJournal: true } });
const costJournals = (tx: Tx, noteId: string) => tx.journalEntry.findMany({ where: { sourceKey: `DELIVERY_COST:${noteId}`, status: { not: 'Cancelled' } }, include: { items: true } });
const book = (w: CostWorld) => ({ fyId: w.fyId, userId: w.userId });

async function salesAccounts(tx: Tx, w: CostWorld) {
  const of = async (role: string) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role } })).accountId;
  return { receivable: await of('AR'), revenue: await of('SALES'), cogs: w.accounts.cogs.id, inventory: w.accounts.inventory.id };
}
const waiting = (tx: Tx, w: CostWorld, on: string, qty: number, unitCost: number) =>
  v425Note(tx, book(w), { partyId: w.customer.id, day: on, lines: [{ itemId: w.item.id, warehouseId: w.warehouseA.id, qty, unitCost }] });
const billing = (w: CostWorld, line: { id: string }, quantity: number) => ({ items: [{ id: line.id, quantity }] });

/** Lock date of the books, read by the period guard. */
async function lockBooks(tx: Tx, until: string) {
  await tx.periodLock.deleteMany({});
  await tx.periodLock.create({ data: { lockDate: new Date(until) } as never });
}

d('partial billing', () => {
  for (const firstCancelled of [0, 1]) {
    it(`60 + 40 on two Invoices, cancel number ${firstCancelled + 1} first`, () => inWorld(async (tx, w) => {
      await stock(tx, w, 100, 1000);
      const note = await deliver(tx, w, `${Y}-03-10`, [{ qty: 100 }]);
      const [line] = note.items;
      const a = await invoiceDelivery(tx, w, `${Y}-03-11`, billing(w, line, 60), { rate: 2000 });
      expect(await noteOf(tx, note.id)).toMatchObject({ billingStatus: 'Partial', invoiceId: a.id });
      expect(await refusalOf(tx, () => invoiceDelivery(tx, w, `${Y}-03-12`, billing(w, line, 41), { rate: 2000 })))
        .toMatchObject({ code: DELIVERY_BILLING_OVER_REST, message: expect.stringMatching(/hanya 40 kg/) });
      const b = await invoiceDelivery(tx, w, `${Y}-03-12`, billing(w, line, 40), { rate: 2000 });
      expect(await noteOf(tx, note.id)).toMatchObject({ billingStatus: 'Billed', invoiceId: a.id });
      expect(await costJournals(tx, note.id)).toHaveLength(1);
      expect(await tx.journalEntry.count({ where: { entryNumber: { in: [a, b].map((i) => `JV-COGS-${i.invoiceNumber}`) } } })).toBe(0);
      const at = async (on: string) => (await openDeliveryQuantities(tx, [note.id], on)).map((l) => l.open.toNumber());
      expect([await at(`${Y}-03-10`), await at(`${Y}-03-11`), await at(`${Y}-03-12`)]).toEqual([[100], [40], [0]]);

      const order = firstCancelled === 0 ? [a, b] : [b, a];
      const left = firstCancelled === 0 ? 40 : 60;
      expect(await refusalOf(tx, () => cancelDeliveryOrderInTx(tx, note.id, w.userId))).toMatchObject({ code: DO_IN_USE });
      await cancelSalesInvoiceInTx(tx, order[0].id);
      const half = await noteOf(tx, note.id);
      expect([half.billingStatus, half.invoiceId, Number(half.items[0].qtyInvoiced), half.costPostedBy]).toEqual(['Partial', order[1].id, left, 'NOTE']);
      expect(await refusalOf(tx, () => cancelDeliveryOrderInTx(tx, note.id, w.userId))).toMatchObject({ code: DO_IN_USE });
      await cancelSalesInvoiceInTx(tx, order[1].id);
      expect(await noteOf(tx, note.id)).toMatchObject({ billingStatus: 'Unbilled', invoiceId: null });
      expect(await costJournals(tx, note.id)).toHaveLength(1);
      await expectBookInLedger(tx, w);
      await cancelDeliveryOrderInTx(tx, note.id, w.userId);
      expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(0);
      await expectBookInLedger(tx, w);
    }));
  }

  it('returns on both Invoices of one note line give back its whole value, no cent more', () => inWorld(async (tx, w) => {
    await stock(tx, w, 3, 33.33);
    const note = await deliver(tx, w, `${Y}-03-10`, [{ qty: 3 }]);
    const parts = [];
    for (const qty of [2, 1]) parts.push(await invoiceDelivery(tx, w, `${Y}-03-11`, billing(w, note.items[0], qty), { rate: 100 }));
    for (const [i, qty] of [2, 1].entries()) {
      const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: parts[i].id } });
      await submitSalesReturnInTx(tx, { salesInvoiceId: parts[i].id, date: `${Y}-03-12`, items: [{ salesInvoiceItemId: line.id, quantity: qty }] }, w.userId);
    }
    expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(0);
    expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '3.000', value: '99.99' });
    await expectBookInLedger(tx, w);
  }));

  it('a sample cannot be billed', () => inWorld(async (tx, w) => {
    await stock(tx, w, 5, 1000);
    const note = await submitDeliveryOrderInTx(tx, {
      noteType: 'SAMPLE', date: `${Y}-03-10`, partyId: w.customer.id,
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 1, unit: 'kg' }],
    }, w.userId);
    expect(await refusalOf(tx, () => invoiceDelivery(tx, w, `${Y}-03-11`, note, { rate: 0 }))).toMatchObject({ code: DELIVERY_BILLING_NOT_BILLABLE });
    expect(await openDeliveryQuantities(tx, [note.id], `${Y}-03-11`)).toEqual([]);
  }));
});

d('goods of a Surat Jalan at Rp0', () => {
  it('are refused on the Invoice, also by a 100% discount; a line its Sales Order gave at Rp0 passes', () => inWorld(async (tx, w) => {
    await stock(tx, w, 10, 1000);
    const note = await deliver(tx, w, `${Y}-03-10`, [{ qty: 5 }]);
    const bill = (rate: number, discount = 0) => submitSalesInvoiceInTx(tx, {
      date: `${Y}-03-11`, partyId: w.customer.id,
      items: [{ itemName: w.item.name, inventoryItemId: w.item.id, deliveryOrderItemId: note.items[0].id, quantity: 5, unit: 'kg', rate, discount }],
    }, w.userId);
    for (const [rate, discount] of [[0, 0], [2000, 100]]) {
      expect(await refusalOf(tx, () => bill(rate, discount))).toMatchObject({ code: DO_ZERO_PRICE, message: expect.stringMatching(/Sampel, Sumbangan atau Pengganti/) });
    }
    const order = await tx.salesOrder.create({
      data: {
        soNumber: `IT-SO-${Date.now()}`, date: new Date(`${Y}-03-09`), partyId: w.customer.id, subtotal: 0, grandTotal: 0, fiscalYearId: w.fyId, createdBy: w.userId, status: 'Submitted',
        items: { create: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 5, unit: 'kg', rate: 0, amount: 0 }] },
      },
      include: { items: true },
    });
    await tx.deliveryOrderItem.update({ where: { id: note.items[0].id }, data: { salesOrderItemId: order.items[0].id } });
    expect(await bill(0)).toMatchObject({ status: 'Paid' });
  }));
});

d('notes and Invoices from before step 12', () => {
  it('a waiting note of 20 Dec billed 8 Jan posts its cost once, dated 20 Dec', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await waiting(tx, w, `${Y}-12-20`, 100, 1000);
    const diff = async (asOf?: Date) => (await findInventoryGlDiffs(tx, { asOf, accountIds: [w.accounts.inventory.id] })).accounts[0];
    expect([(await diff()).doUninvoiced.toNumber(), (await diff()).difference.toNumber()]).toEqual([100_000, 0]);
    await invoiceDelivery(tx, w, `${Y + 1}-01-08`, billing(w, note.lines[0], 60), { rate: 2000 });
    await invoiceDelivery(tx, w, `${Y + 1}-01-09`, billing(w, note.lines[0], 40), { rate: 2000 });
    const journals = await costJournals(tx, note.id);
    expect(journals.map((j) => day(j.date))).toEqual([`${Y}-12-20`]);
    expect(await noteOf(tx, note.id)).toMatchObject({ costPostedBy: 'BILLING', billingStatus: 'Billed' });
    await expectBookInLedger(tx, w);
    const yearEnd = await diff(new Date(`${Y + 1}-01-01`));
    expect([yearEnd.doUninvoiced.toNumber(), yearEnd.difference.toNumber()]).toEqual([0, 0]);
  }));

  it('with December locked the billing is refused until the transition ran', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await waiting(tx, w, `${Y}-12-20`, 100, 1000);
    await lockBooks(tx, `${Y}-12-31`);
    expect(await refusalOf(tx, () => invoiceDelivery(tx, w, `${Y + 1}-01-08`, billing(w, note.lines[0], 100), { rate: 2000 })))
      .toMatchObject({ code: DO_COST_PENDING, message: expect.stringMatching(/Jurnal Peralihan/) });
  }));

  it('an edited waiting note stays waiting and its true-up is not counted twice', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await waiting(tx, w, `${Y}-03-10`, 50, 1000);
    await stock(tx, w, 50, 1500, `${Y}-03-11`);
    await deliver(tx, w, `${Y}-03-12`, [{ qty: 20 }]);
    await editDeliveryOrderInTx(tx, note.id, {
      date: `${Y}-03-10`, partyId: w.customer.id,
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: 'Barang uji', quantity: 30, unit: 'kg' }],
    }, w.userId);
    expect(await noteOf(tx, note.id)).toMatchObject({ costPostedBy: null, cogsJournalId: null });
    await invoiceDelivery(tx, w, `${Y}-03-20`, billing(w, note.lines[0], 30), { rate: 2000 });
    expect(await costJournals(tx, note.id)).toHaveLength(1);
    await expectBookInLedger(tx, w);
  }));

  /** Note 14 Aug, old Invoice 10 Dec, cancelled in the next year. */
  const oldInvoice = async (tx: Tx, w: CostWorld) => {
    await stock(tx, w, 100, 1000);
    const note = await waiting(tx, w, `${Y}-08-14`, 100, 1000);
    const invoice = await v425Invoice(tx, book(w), { partyId: w.customer.id, day: `${Y}-12-10`, deliveryOrderId: note.id, rate: 2000, accounts: await salesAccounts(tx, w) });
    await tx.salesInvoice.update({ where: { id: invoice.id }, data: { submittedAt: new Date() } });
    return { note, invoice };
  };
  const costAfterCancel = async (tx: Tx, w: CostWorld, ids: { note: { id: string }; invoice: { id: string; number: string } }) => {
    await cancelSalesInvoiceInTx(tx, ids.invoice.id);
    expect(await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-COGS-${ids.invoice.number}` } })).toMatchObject({ status: 'Cancelled' });
    expect(await noteOf(tx, ids.note.id)).toMatchObject({ costPostedBy: 'NOTE', billingStatus: 'Unbilled', invoiceId: null });
    await expectBookInLedger(tx, w);
    expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(100_000);
    return (await costJournals(tx, ids.note.id)).map((j) => day(j.date));
  };
  it('old Invoice cancelled, nothing locked: cost on the delivery day', () => inWorld(async (tx, w) => {
    expect(await costAfterCancel(tx, w, await oldInvoice(tx, w))).toEqual([`${Y}-08-14`]);
  }));
  it('old Invoice cancelled, locked at 30 Nov: cost on 1 Dec of the note year', () => inWorld(async (tx, w) => {
    const ids = await oldInvoice(tx, w);
    await lockBooks(tx, `${Y}-11-30`);
    expect(await costAfterCancel(tx, w, ids)).toEqual([`${Y}-12-01`]);
  }));
  it('old Invoice cancelled, note year closed: cost on the date of the voided journal', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await waiting(tx, w, `${Y}-08-14`, 100, 1000);
    const invoice = await v425Invoice(tx, { fyId: w.nextFyId!, userId: w.userId }, { partyId: w.customer.id, day: `${Y + 1}-01-10`, deliveryOrderId: note.id, rate: 2000, accounts: await salesAccounts(tx, w) });
    await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: true } });
    expect(await costAfterCancel(tx, w, { note, invoice })).toEqual([`${Y + 1}-01-10`]);
  }));

  it('the rest of a note an old Invoice billed in part waits for the decision', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await v425Note(tx, book(w), { partyId: w.customer.id, day: `${Y}-08-14`, lines: [60, 40].map((qty) => ({ itemId: w.item.id, warehouseId: w.warehouseA.id, qty, unitCost: 1000 })) });
    await v425Invoice(tx, book(w), { partyId: w.customer.id, day: `${Y}-12-10`, deliveryOrderId: note.id, rate: 2000, accounts: await salesAccounts(tx, w), lineIds: [note.lines[0].id] });
    expect(await refusalOf(tx, () => invoiceDelivery(tx, w, `${Y}-12-11`, billing(w, note.lines[1], 40), { rate: 2000 }))).toMatchObject({ code: DELIVERY_BILLING_OLD_REST });
  }));

  it('a note whose cost went to 3.2 is returned after billing against 3.2', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await waiting(tx, w, `${Y}-08-14`, 100, 1000);
    await ensureNoteCostInTx(tx, note.id, { by: 'TRANSITION', actorId: w.userId, contraAccountId: w.openingEquity });
    const invoice = await invoiceDelivery(tx, w, `${Y + 1}-01-08`, billing(w, note.lines[0], 100), { rate: 2000 });
    const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoice.id } });
    await submitSalesReturnInTx(tx, { salesInvoiceId: invoice.id, date: `${Y + 1}-01-09`, items: [{ salesInvoiceItemId: line.id, quantity: 100 }] }, w.userId);
    expect([(await glBalance(tx, w.openingEquity)).toNumber(), (await glBalance(tx, w.accounts.cogs.id)).toNumber()]).toEqual([0, 0]);
    await expectBookInLedger(tx, w);
  }));

  it('a note made from an old direct Invoice is billed by it and has no cost of its own', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const { deliveryOrderId, invoiceId } = await legacyDirectSaleWithNote(tx, w, { day: `${Y}-03-10`, qty: 10, rate: 2000 });
    expect(await noteOf(tx, deliveryOrderId)).toMatchObject({ costPostedBy: 'INVOICE', billingStatus: 'Billed', invoiceId });
    await cancelSalesInvoiceInTx(tx, invoiceId);
    expect(await noteOf(tx, deliveryOrderId)).toMatchObject({ status: 'Cancelled', cogsJournalId: null, invoiceId });
    expect(await costJournals(tx, deliveryOrderId)).toEqual([]);
  }));
});
