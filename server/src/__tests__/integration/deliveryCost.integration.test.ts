/**
 * The cost journal of a Surat Jalan (step 12 rules 10 and 13): each type's account, book = ledger after
 * submit, edit, cancel, return and negative-stock settlement, and the refusals before a write.
 * Rollback transactions, fiscal years 2676 and 2677.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { inSavepoint } from '../helpers/routeHarness';
import { expectBookInLedger, inCostWorld, refusalOf, type CostWorld } from '../helpers/deliveryCostWorld';
import { addItem, deliver, glBalance, bookOf, invoiceDelivery, receiveStock } from '../helpers/salesFlowFixture';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { editDeliveryOrderInTx } from '../../services/deliveryOrderEdit';
import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { DO_NEGATIVE_STOCK_SALES_ONLY, DO_PRICE_NOT_ALLOWED, DO_TYPE_LOCKED, DO_ZERO_PRICE, assertNegativeStockAllowed } from '../../services/deliveryOrderRules';
import { DO_ITEM_ACCOUNT_CHANGED } from '../../services/deliveryCost';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { assertItemAccountChange, ITEM_ACCOUNT_HAS_STOCK } from '../../services/inventory/itemMasterGuard';
import { setNotePricesInTx } from '../../services/deliveryPrices';
import { STOCK_INSUFFICIENT } from '../../services/inventory/stockLocks';
import { ITEM_CONSIGNED } from '../../services/inventory/consignmentGuard';
import { submitStockTransferInTx } from '../../services/stockTransfer';
import type { NoteType } from '../../services/deliveryCost';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2676;
const IN_DAY = `${Y}-03-01`;
const DAY = `${Y}-03-10`;
const LATER = `${Y}-03-20`;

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

const inWorld = (fn: (tx: Tx, w: CostWorld) => Promise<void>) => inCostWorld(prisma, Y, fn);
const stock = (tx: Tx, w: CostWorld, qty: number, avg: number, day = IN_DAY) => receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty, avg, day });
const noteBody = (w: CostWorld, qty: number, more: object = {}, line: object = {}) => ({
  date: DAY, partyId: w.customer.id, ...more,
  items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: qty, unit: 'kg', ...line }],
});
const typed = (tx: Tx, w: CostWorld, noteType: NoteType, qty: number) => submitDeliveryOrderInTx(tx, noteBody(w, qty, { noteType }), w.userId);

async function costOf(tx: Tx, noteId: string) {
  const note = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: noteId }, include: { cogsJournal: { include: { items: true } } } });
  const sum = (accountId: string) => (note.cogsJournal?.items ?? []).filter((l) => l.accountId === accountId)
    .reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0);
  return { note, journal: note.cogsJournal, sum };
}

/** Item 1 is taxable and the company PKP at 11%. */
async function makePkp(tx: Tx, w: CostWorld) {
  await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
  const settings = await tx.companySettings.findFirst({ select: { id: true } });
  const data = { taxStatus: 'PKP' as const, pkpSince: new Date(`${Y}-01-01`), pkpUntil: null, defaultVatPct: 11 };
  if (settings) await tx.companySettings.update({ where: { id: settings.id }, data });
  else await tx.companySettings.create({ data: { name: 'IT', ...data } as never });
}

d('cost journal of a Surat Jalan', () => {
  it('each type debits its own account on the note date; only a sales note is billable', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const cases: [NoteType, string, string][] = [
      ['SALES', w.accounts.cogs.id, 'JV-COGS-'], ['SAMPLE', w.sample, 'JV-'], ['DONATION', w.donation, 'JV-'], ['REPLACEMENT', w.replacement, 'JV-'],
    ];
    for (const [type, account, prefix] of cases) {
      const { id } = await typed(tx, w, type, 5);
      const { note, journal, sum } = await costOf(tx, id);
      expect([type, sum(account), sum(w.accounts.inventory.id)]).toEqual([type, 5000, -5000]);
      expect(journal!.entryNumber).toBe(`${prefix}${note.doNumber}`);
      expect(journal!.date.toISOString().slice(0, 10)).toBe(DAY);
      expect(note).toMatchObject({ noteType: type, costPostedBy: 'NOTE', billingStatus: type === 'SALES' ? 'Unbilled' : 'NotBillable' });
      await expectBookInLedger(tx, w);
    }
  }));

  it('a consignment return debits HPP and holds goods of that Customer only; no other type may take them', () => inWorld(async (tx, w) => {
    await stock(tx, w, 10, 100);
    expect(await refusalOf(tx, () => typed(tx, w, 'CONSIGNMENT_RETURN', 1))).toMatchObject({ code: ITEM_CONSIGNED });
    const base = await addItem(tx, 'BASIS', w.accounts.inventory.id);
    await tx.$executeRaw`UPDATE inventory_items SET consignment_owner_id = ${w.customer.id}, base_item_id = ${base.id} WHERE id = ${w.item.id}`;
    for (const type of ['SALES', 'SAMPLE'] as const) expect(await refusalOf(tx, () => typed(tx, w, type, 1))).toMatchObject({ code: ITEM_CONSIGNED });
    const { id } = await typed(tx, w, 'CONSIGNMENT_RETURN', 4);
    const { sum, note } = await costOf(tx, id);
    expect([sum(w.accounts.cogs.id), note.billingStatus]).toEqual([400, 'NotBillable']);
  }));

  it('a sample of a PKP company: 222.000 to 6.42, stock 200.000, VAT 22.000, stored on the line', () => inWorld(async (tx, w) => {
    await makePkp(tx, w);
    await stock(tx, w, 100, 2000);
    const { id } = await typed(tx, w, 'SAMPLE', 100);
    const { sum } = await costOf(tx, id);
    expect([sum(w.sample), sum(w.accounts.inventory.id), sum(w.taxOutput)]).toEqual([222_000, -200_000, -22_000]);
    const [line] = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: id } });
    expect([line.vatStatus, Number(line.vatBase), Number(line.vatPct), Number(line.vatAmount)]).toEqual(['TAXABLE', 200_000, 11, 22_000]);
    await cancelDeliveryOrderInTx(tx, id, w.userId);
    expect((await glBalance(tx, w.taxOutput)).toNumber()).toBe(0);
    expect((await glBalance(tx, w.sample)).toNumber()).toBe(0);
    await expectBookInLedger(tx, w);
  }));

  it('goods without value: no journal, the note is still billable', () => inWorld(async (tx, w) => {
    const { id } = await submitDeliveryOrderInTx(tx, { date: DAY, partyId: w.customer.id, items: [{ itemName: 'Ongkos kirim', quantity: 1, unit: 'trip' }] }, w.userId);
    const { note } = await costOf(tx, id);
    expect(note).toMatchObject({ costPostedBy: 'ZERO', cogsJournalId: null, billingStatus: 'Unbilled' });
  }));

  it('a stock transfer posts no journal', () => inWorld(async (tx, w) => {
    await stock(tx, w, 10, 1000);
    const before = await tx.journalEntry.count();
    await submitStockTransferInTx(tx, {
      date: DAY, fromWarehouseId: w.warehouseA.id, toWarehouseId: w.warehouseB.id, items: [{ itemId: w.item.id, quantity: 4 }],
    } as never, w.userId);
    expect(await tx.journalEntry.count()).toBe(before);
    await expectBookInLedger(tx, w);
  }));

  it('an edit reposts the cost once, keeps line ids and prices, and a cancel leaves nothing', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const note = await submitDeliveryOrderInTx(tx, {
      date: DAY, partyId: w.customer.id,
      items: [noteBody(w, 10, {}, { price: 1500, priceTaxPct: 0 }).items[0], { itemName: 'Karung', quantity: 2, unit: 'pcs', price: 500 }],
    }, w.userId);
    const lines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: note.id }, orderBy: { itemName: 'asc' } });
    await editDeliveryOrderInTx(tx, note.id, {
      date: LATER, partyId: w.customer.id, items: [noteBody(w, 6).items[0], { itemName: 'Karung', quantity: 3, unit: 'pcs' }],
    }, w.userId);
    const after = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: note.id }, orderBy: { itemName: 'asc' } });
    expect(after.map((l) => [l.id, Number(l.quantity), Number(l.price), l.priceSetBy])).toEqual([
      [lines[0].id, 6, 1500, w.userId], [lines[1].id, 3, 500, w.userId],
    ]);
    const { journal, sum } = await costOf(tx, note.id);
    expect([journal!.entryNumber, sum(w.accounts.cogs.id), journal!.date.toISOString().slice(0, 10)]).toEqual([`JV-COGS-${note.doNumber}-R2`, 6000, LATER]);
    await expectBookInLedger(tx, w);
    expect(await refusalOf(tx, () => editDeliveryOrderInTx(tx, note.id, noteBody(w, 1, { noteType: 'SAMPLE' }), w.userId))).toMatchObject({ code: DO_TYPE_LOCKED });

    await cancelDeliveryOrderInTx(tx, note.id, w.userId);
    expect((await glBalance(tx, w.accounts.cogs.id)).toNumber()).toBe(0);
    expect(await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({ costPostedBy: null, cogsJournalId: null });
    await expectBookInLedger(tx, w);
  }));

  it('negative stock settled by a later receipt, returned and return cancelled: book = ledger', () => inWorld(async (tx, w) => {
    await stock(tx, w, 10, 1000);
    const note = await submitDeliveryOrderInTx(tx, noteBody(w, 15, { allowNegativeStock: true, negativeStockReason: 'uji stok minus' }), w.userId);
    await expectBookInLedger(tx, w);
    await stock(tx, w, 20, 1200, `${Y}-03-12`);
    await expectBookInLedger(tx, w);
    const invoice = await invoiceDelivery(tx, w, LATER, note, { rate: 2000 });
    const invoiceLine = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoice.id } });
    const ret = await submitSalesReturnInTx(tx, { salesInvoiceId: invoice.id, date: LATER, items: [{ salesInvoiceItemId: invoiceLine.id, quantity: 5 }] }, w.userId);
    await expectBookInLedger(tx, w);
    await cancelSalesReturnInTx(tx, ret!.id);
    await expectBookInLedger(tx, w);
  }));

  it('refused before a write: group COGS, Rp0 on a sale, price on a sample, too little stock for a sample (also when approved)', () => inWorld(async (tx, w) => {
    await stock(tx, w, 5, 1000);
    const count = () => tx.deliveryOrder.count();
    const before = await count();
    for (const line of [{ price: 0 }, { price: 100, priceDiscount: 100 }]) {
      const zero = await refusalOf(tx, () => submitDeliveryOrderInTx(tx, noteBody(w, 1, {}, line), w.userId));
      expect(zero).toMatchObject({ code: DO_ZERO_PRICE, message: expect.stringMatching(/Sampel, Sumbangan atau Pengganti/) });
    }
    expect(await refusalOf(tx, () => submitDeliveryOrderInTx(tx, noteBody(w, 1, { noteType: 'SAMPLE' }, { price: 10 }), w.userId))).toMatchObject({ code: DO_PRICE_NOT_ALLOWED });
    // An approved request arrives with allowNegativeStock: true for every type (services/approvalDecision.ts).
    expect(await refusalOf(tx, () => submitDeliveryOrderInTx(tx, noteBody(w, 6, { noteType: 'SAMPLE', allowNegativeStock: true }), w.userId))).toMatchObject({ code: STOCK_INSUFFICIENT });
    expect(() => assertNegativeStockAllowed('SAMPLE', true)).toThrow(expect.objectContaining({ code: DO_NEGATIVE_STOCK_SALES_ONLY }));
    await tx.account.update({ where: { id: w.accounts.cogs.id }, data: { isGroup: true } });
    const group = await refusalOf(tx, () => deliver(tx, w, DAY, [{ qty: 1 }]));
    expect(group.message).toMatch(/grup|group/i);
    expect(await count()).toBe(before);
  }));

  it('a cost journal that cannot be posted takes the stock back with it', () => inWorld(async (tx, w) => {
    await stock(tx, w, 5, 1000);
    const before = await bookOf(tx, w.item.id);
    await tx.account.update({ where: { id: w.accounts.inventory.id }, data: { isActive: false } });
    await expect(inSavepoint(tx, () => deliver(tx, w, DAY, [{ qty: 1 }]))).rejects.toThrow();
    expect(await bookOf(tx, w.item.id)).toEqual(before);
  }));

  it('prices on a note: saved with who and when, cleared with null, refused at Rp0', () => inWorld(async (tx, w) => {
    await stock(tx, w, 5, 1000);
    const note = await deliver(tx, w, DAY, [{ qty: 5 }]);
    const [line] = note.items;
    const set = (price: number | null) => setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: line.id, price, discountPct: 5, taxPct: 0 }], w.userId);
    const stored = () => tx.deliveryOrderItem.findUniqueOrThrow({ where: { id: line.id } });
    await set(90_000);
    const first = await stored();
    expect([Number(first.price), Number(first.priceDiscount), Number(first.priceTaxPct), first.priceSetBy]).toEqual([90_000, 5, 0, w.userId]);
    expect(first.priceSetAt).toBeInstanceOf(Date);
    expect(await refusalOf(tx, () => set(0))).toMatchObject({ code: DO_ZERO_PRICE });
    await set(null);
    expect(await stored()).toMatchObject({ price: null, priceDiscount: null, priceTaxPct: null, priceSetBy: null, priceSetAt: null });
  }));

  it('a price that is stored as Rp0 is refused, on a new note and on a saved one', () => inWorld(async (tx, w) => {
    await stock(tx, w, 5, 1000);
    for (const line of [{ price: 0.004 }, { price: 1000, priceDiscount: 99.996 }]) {
      expect(await refusalOf(tx, () => submitDeliveryOrderInTx(tx, noteBody(w, 5, {}, line), w.userId))).toMatchObject({ code: DO_ZERO_PRICE });
    }
    const note = await deliver(tx, w, DAY, [{ qty: 5 }]);
    const set = (price: number, discountPct: number) => setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: note.items[0].id, price, discountPct }], w.userId);
    expect(await refusalOf(tx, () => set(0.004, 0))).toMatchObject({ code: DO_ZERO_PRICE });
    expect(await refusalOf(tx, () => set(1000, 99.996))).toMatchObject({ code: DO_ZERO_PRICE });
    await set(0.005, 0);
    expect(Number((await tx.deliveryOrderItem.findUniqueOrThrow({ where: { id: note.items[0].id } })).price)).toBe(0.01);
  }));

  it('an edit that sends back price null changes nothing: on a sample, on a Sales Order line, and it clears a typed one', () => inWorld(async (tx, w) => {
    await stock(tx, w, 100, 1000);
    const none = { price: null, priceDiscount: null, priceTaxPct: null };
    const sample = await typed(tx, w, 'SAMPLE', 5);
    await editDeliveryOrderInTx(tx, sample.id, noteBody(w, 4, {}, none), w.userId);
    expect((await costOf(tx, sample.id)).sum(w.sample)).toBe(4000);

    const order = await tx.salesOrder.create({
      data: {
        soNumber: `IT-SO-${Date.now()}`, date: new Date(DAY), partyId: w.customer.id, subtotal: 20_000, grandTotal: 20_000, fiscalYearId: w.fyId, createdBy: w.userId, status: 'Submitted',
        items: { create: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 10, unit: 'kg', rate: 2000, amount: 20_000 }] },
      },
      include: { items: true },
    });
    const ordered = await typed(tx, w, 'SALES', 5);
    await tx.deliveryOrder.update({ where: { id: ordered.id }, data: { salesOrderId: order.id } });
    await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: ordered.id }, data: { salesOrderItemId: order.items[0].id } });
    const orderLine = { salesOrderItemId: order.items[0].id };
    await editDeliveryOrderInTx(tx, ordered.id, noteBody(w, 4, {}, { ...none, ...orderLine }), w.userId);
    expect(await refusalOf(tx, () => editDeliveryOrderInTx(tx, ordered.id, noteBody(w, 4, {}, { price: 10, ...orderLine }), w.userId))).toMatchObject({ code: DO_PRICE_NOT_ALLOWED });

    const priced = await submitDeliveryOrderInTx(tx, noteBody(w, 5, {}, { price: 1500 }), w.userId);
    await editDeliveryOrderInTx(tx, priced.id, noteBody(w, 5, {}, none), w.userId);
    expect(await tx.deliveryOrderItem.findFirstOrThrow({ where: { deliveryOrderId: priced.id } })).toMatchObject({ price: null, priceSetBy: null });
  }));

  it('an edit never gives a line the price of another line of the same goods', () => inWorld(async (tx, w) => {
    await stock(tx, w, 1000, 1000);
    const line = (quantity: number, price?: number) => noteBody(w, quantity, {}, price === undefined ? {} : { price }).items[0];
    const two = async () => (await submitDeliveryOrderInTx(tx, { ...noteBody(w, 1), items: [line(100, 1000), line(50, 2000)] }, w.userId)).id;
    const prices = async (id: string) => (await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: id }, orderBy: { quantity: 'asc' } }))
      .map((l) => [Number(l.quantity), l.price === null ? null : Number(l.price)]);
    const edited = async (items: object[]) => {
      const id = await two();
      await editDeliveryOrderInTx(tx, id, { ...noteBody(w, 1), items } as never, w.userId);
      return prices(id);
    };
    expect(await edited([line(60)])).toEqual([[60, null]]);
    expect(await edited([line(60, 2000)])).toEqual([[60, 2000]]);
    expect(await edited([line(50)])).toEqual([[50, 2000]]);
    expect(await edited([line(100), line(60)])).toEqual([[60, 2000], [100, 1000]]);
  }));

  it('the inventory account of an item stays while a note can be cancelled or edited, also at stock 0', () => inWorld(async (tx, w) => {
    const role = await tx.systemAccountMapping.findFirstOrThrow({ where: { role: 'INVENTORY' }, include: { account: true } });
    const other = await tx.account.create({
      data: { name: 'IT Persediaan lain', accountNumber: `${role.account.accountNumber}.97`, accountType: 'ASSET', rootType: 'ASSET', parentId: role.account.parentId },
    });
    await stock(tx, w, 5, 1000);
    const sample = await typed(tx, w, 'SAMPLE', 5);
    expect(await refusalOf(tx, () => assertItemAccountChange(tx, w.item.id, other.id))).toMatchObject({ code: ITEM_ACCOUNT_HAS_STOCK, message: expect.stringContaining(sample.doNumber) });
    await tx.periodLock.deleteMany({});
    await tx.periodLock.create({ data: { lockDate: new Date(`${Y}-03-31`) } });
    await assertItemAccountChange(tx, w.item.id, other.id);
    await tx.periodLock.deleteMany({});
    await cancelDeliveryOrderInTx(tx, sample.id, w.userId);
    await expectBookInLedger(tx, w);

    // Billed whole, the account is free. Once the Invoice is gone, the note no longer goes back to the old one.
    const note = await deliver(tx, w, DAY, [{ qty: 5 }]);
    const invoice = await invoiceDelivery(tx, w, LATER, note, { rate: 2000 });
    await assertItemAccountChange(tx, w.item.id, other.id);
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { accountId: other.id } });
    await cancelSalesInvoiceInTx(tx, invoice.id);
    expect(await refusalOf(tx, () => cancelDeliveryOrderInTx(tx, note.id, w.userId))).toMatchObject({ code: DO_ITEM_ACCOUNT_CHANGED });
    expect(await refusalOf(tx, () => editDeliveryOrderInTx(tx, note.id, noteBody(w, 4), w.userId))).toMatchObject({ code: DO_ITEM_ACCOUNT_CHANGED });
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { accountId: w.accounts.inventory.id } });
    await cancelDeliveryOrderInTx(tx, note.id, w.userId);
    await expectBookInLedger(tx, w);
  }));
});
