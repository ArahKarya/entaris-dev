/**
 * Integration test: VAT on sales documents (step 12, rule 1), through the routes. Rollback transactions,
 * fiscal year 2692. The rate comes from the item's status on the Quotation, Proforma, Sales Order and
 * Invoice; a Non PKP company refuses a rate; without a tax status everything stays as sent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
const accrual = vi.hoisted(() => ({ linkedAt: [] as number[] }));
vi.mock('../../services/revenueAccrual', async (original) => ({
  ...(await original<typeof import('../../services/revenueAccrual')>()),
  refreshDeliveryAccrualInTx: async (tx: Tx, noteIds: readonly string[]) => {
    accrual.linkedAt.push(await tx.deliveryOrderItem.count({ where: { deliveryOrderId: { in: [...noteIds] }, salesOrderItemId: { not: null }, deliveryOrder: { salesOrderId: { not: null } } } }));
  },
}));

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import proformaInvoicesRouter from '../../routes/proformaInvoices';
import quotationsRouter from '../../routes/quotations';
import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import { loadVatSettings } from '../../services/vat/regime';
import { salesVatChecks } from '../../services/step12Checks/salesVatChecks';
import type { CloseCheckYear } from '../../services/fiscalYearCloseTypes';
import { glBalance } from '../helpers/salesFlowFixture';
import { billNote, call, goods, inSalesVatWorld, setItemVat, shipOrder, type SalesVatWorld } from '../helpers/salesVatFixture';
import { setCompanyVat } from '../helpers/purchaseVatFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2692;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (fn: (tx: Tx, w: SalesVatWorld) => Promise<void>) => () => inSalesVatWorld(prisma, state, Y, fn);

/** A PKP company whose first item is taxable and whose second is exempt. */
const inPkpWorld = (fn: (tx: Tx, w: SalesVatWorld) => Promise<void>) => inWorld(async (tx, w) => {
  await setCompanyVat(tx, Y, { taxStatus: 'PKP' });
  await setItemVat(tx, w.item.id, 'TAXABLE');
  await setItemVat(tx, w.other.id, 'EXEMPT');
  await fn(tx, w);
});

const doc = (w: SalesVatWorld, items: unknown[], over: Record<string, unknown> = {}) => ({ date: w.day, validUntil: w.day, partyId: w.customer.id, items, ...over });
const order = (w: SalesVatWorld, items: unknown[], over: Record<string, unknown> = {}, status = 201) => call(w, salesOrdersRouter, 'post', '/', doc(w, items, over), status);
type Lines = { items: { id: string; itemName: string; taxPct: string | null; vatStatus: string | null }[] };
const vatOf = ({ items }: Lines) => Object.fromEntries(items.map((l) => [l.itemName, [l.taxPct === null ? null : Number(l.taxPct), l.vatStatus]]));

d('PKP: the rate follows the item', () => {
  it('fills order, quotation, proforma and Invoice; the mixed order taxes only the taxable line', inPkpWorld(async (tx, w) => {
    const lines = [goods(w.item), goods(w.other)];
    const expected = { [w.item.name]: [11, 'TAXABLE'], [w.other.name]: [0, 'EXEMPT'] };
    const so = await order(w, lines);
    expect(vatOf(so)).toEqual(expected);
    expect([Number(so.subtotal), Number(so.grandTotal), Number(so.taxPct)]).toEqual([200_000, 211_000, 0]);
    for (const router of [quotationsRouter, proformaInvoicesRouter]) {
      const made = await call(w, router, 'post', '/', doc(w, lines), 201);
      expect(vatOf(made)).toEqual(expected);
      expect(Number(made.grandTotal)).toBe(211_000);
    }
    const invoice = await billNote(w, await shipOrder(w, so.id, so.items));
    expect(vatOf(invoice)).toEqual(expected);
    expect(Number(invoice.grandTotal)).toBe(211_000);
    expect((await glBalance(tx, w.vatAccount)).abs().toNumber()).toBe(11_000);
  }));

  it('GET /delivery-orders/pending hands the form the rate, status and order day of every line', inPkpWorld(async (_tx, w) => {
    const so = await order(w, [goods(w.item), goods(w.other)]);
    const noteId = await shipOrder(w, so.id, so.items);
    const res = await callRoute(deliveryOrdersRouter, 'get', '/pending', { userId: w.userId, query: { partyId: w.customer.id } });
    const note = (res.body as { id: string; items: { itemName: string; salesOrderItem: { taxPct: string; vatStatus: string; salesOrder: { date: Date } } }[] }[]).find((n) => n.id === noteId)!;
    const handed = note.items.map(({ itemName, salesOrderItem: l }) => [itemName, Number(l.taxPct), l.vatStatus, l.salesOrder.date.toISOString().slice(0, 10)]);
    expect(handed).toHaveLength(2);
    expect(handed).toEqual(expect.arrayContaining([[w.item.name, 11, 'TAXABLE', w.day], [w.other.name, 0, 'EXEMPT', w.day]]));
  }));

  it('an order rate for all lines leaves the exempt line at 0; a rate typed on it is refused', inPkpWorld(async (_tx, w) => {
    const so = await order(w, [goods(w.item), goods(w.other)], { taxPct: 11 });
    expect(vatOf(so)).toEqual({ [w.item.name]: [11, 'TAXABLE'], [w.other.name]: [0, 'EXEMPT'] });
    expect((await order(w, [goods(w.other, { taxPct: 11 })], {}, 400)).code).toBe('VAT_ITEM_NOT_TAXABLE');
  }));

  it('0 stays 0, a line without a status takes what is sent, and a WAPU customer is charged none', inPkpWorld(async (tx, w) => {
    expect(vatOf(await order(w, [goods(w.item, { taxPct: 0 })]))).toEqual({ [w.item.name]: [0, 'TAXABLE'] });
    const free = await order(w, [{ itemName: 'Ongkos kirim', quantity: 1, unit: 'rit', rate: 1_000, taxPct: 11 }, goods(w.item)]);
    expect(vatOf(free)).toEqual({ 'Ongkos kirim': [11, null], [w.item.name]: [11, 'TAXABLE'] });
    await tx.party.update({ where: { id: w.customer.id }, data: { isWapu: true } });
    expect(vatOf(await order(w, [goods(w.item)]))).toEqual({ [w.item.name]: [0, 'TAXABLE'] });
  }));

  it('a WAPU customer keeps a rate that was sent for the order or agreed before', inPkpWorld(async (tx, w) => {
    const agreed = { [w.item.name]: [11, 'TAXABLE'] };
    const so = await order(w, [goods(w.item)]);
    await tx.party.update({ where: { id: w.customer.id }, data: { isWapu: true } });
    expect(vatOf(await order(w, [goods(w.item)], { taxPct: 11 }))).toEqual(agreed);
    const edited = await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.item)]), 200, so.id);
    expect(vatOf(edited)).toEqual(agreed);
    expect(Number((await billNote(w, await shipOrder(w, so.id, edited.items))).grandTotal)).toBe(111_000);
  }));

  it('refuses a taxable line without a rate while the company has no default rate', inPkpWorld(async (tx, w) => {
    await tx.companySettings.update({ where: { slug: 'default' }, data: { defaultVatPct: null } });
    expect((await order(w, [goods(w.item)], {}, 400)).code).toBe('VAT_DEFAULT_NOT_SET');
  }));

  it('an open order keeps its rate and status when the item changes, on an edit and on the Invoice', inPkpWorld(async (tx, w) => {
    const so = await order(w, [goods(w.item)]);
    await setItemVat(tx, w.item.id, 'EXEMPT');
    const kept = { [w.item.name]: [11, 'TAXABLE'] };
    expect(vatOf(await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.item, { quantity: 20, taxPct: 11 })]), 200, so.id))).toEqual(kept);
    const edited = await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.item)]), 200, so.id);
    expect(vatOf(edited)).toEqual(kept);
    const noteId = await shipOrder(w, so.id, edited.items);
    expect(vatOf(await billNote(w, noteId, { taxPct: 11 }))).toEqual(kept);
  }));

  it('an edit that sends the stored order rate keeps the rate of each line; another order rate replaces them', inPkpWorld(async (tx, w) => {
    await setItemVat(tx, w.other.id, null);
    const so = await order(w, [goods(w.item), goods(w.other, { taxPct: 5 })]);
    const edit = (over: Record<string, unknown>) => call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.item), goods(w.other)], over), 200, so.id);
    expect(vatOf(await edit({ taxPct: Number(so.taxPct) }))).toEqual({ [w.item.name]: [11, 'TAXABLE'], [w.other.name]: [5, null] });
    const third = { itemName: 'Pakan baru', quantity: 10, unit: 'kg', rate: 10_000 };
    const item = await tx.inventoryItem.create({ data: { code: `IT-SV3-${Date.now()}`, name: third.itemName, unit: 'kg', vatStatus: 'TAXABLE' } });
    const longer = await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.item), goods(w.other), { ...third, inventoryItemId: item.id }], { taxPct: 0 }), 200, so.id);
    expect(vatOf(longer)).toEqual({ [w.item.name]: [11, 'TAXABLE'], [w.other.name]: [5, null], [third.itemName]: [11, 'TAXABLE'] });
    expect(vatOf(await edit({ taxPct: 12 }))).toEqual({ [w.item.name]: [12, 'TAXABLE'], [w.other.name]: [12, null] });
  }));

  it('a quotation hands its rates to the order and the proforma, an order to its proforma', inPkpWorld(async (tx, w) => {
    const quotation = await call(w, quotationsRouter, 'post', '/', doc(w, [goods(w.item, { taxPct: 5 })]), 201);
    await tx.quotation.update({ where: { id: quotation.id }, data: { status: 'Accepted' } });
    const five = { [w.item.name]: [5, 'TAXABLE'] };
    const so = await order(w, [goods(w.item)], { quotationId: quotation.id });
    expect(vatOf(so)).toEqual(five);
    expect(vatOf(await call(w, proformaInvoicesRouter, 'post', '/', doc(w, [goods(w.item)], { quotationId: quotation.id }), 201))).toEqual(five);
    expect(vatOf(await call(w, proformaInvoicesRouter, 'post', '/', doc(w, [goods(w.item)], { salesOrderId: so.id }), 201))).toEqual(five);
  }));

  it('a 0 from before the PKP start is no agreed rate: what is ordered then and delivered after it is taxed', inPkpWorld(async (tx, w) => {
    await tx.companySettings.update({ where: { slug: 'default' }, data: { pkpSince: new Date(w.day) } });
    const before = { date: `${Y}-05-10`, validUntil: `${Y}-06-10` };
    const taxed = { [w.item.name]: [11, 'TAXABLE'], [w.other.name]: [0, 'EXEMPT'] };
    const lines = [goods(w.item), goods(w.other)];
    const so = await order(w, lines, before);
    expect([vatOf(so)[w.item.name], Number(so.grandTotal)]).toEqual([[0, 'TAXABLE'], 200_000]);
    expect(vatOf(await call(w, proformaInvoicesRouter, 'post', '/', doc(w, lines, { salesOrderId: so.id }), 201))).toEqual(taxed);
    const invoice = await billNote(w, await shipOrder(w, so.id, so.items));
    expect([vatOf(invoice), Number(invoice.grandTotal)]).toEqual([taxed, 211_000]);
    expect((await glBalance(tx, w.vatAccount)).abs().toNumber()).toBe(11_000);

    const quotation = await call(w, quotationsRouter, 'post', '/', doc(w, lines, before), 201);
    await tx.quotation.update({ where: { id: quotation.id }, data: { status: 'Accepted' } });
    expect(vatOf(await order(w, lines, { quotationId: quotation.id }))).toEqual(taxed);
    const moved = await order(w, lines, before);
    expect(vatOf(await call(w, salesOrdersRouter, 'put', '/:id', doc(w, lines, { taxPct: 0 }), 200, moved.id))).toEqual(taxed);
  }));

  it('a 0 typed while the company was PKP stays 0 on the Invoice', inPkpWorld(async (_tx, w) => {
    const so = await order(w, [goods(w.item, { taxPct: 0 })]);
    expect(Number((await billNote(w, await shipOrder(w, so.id, so.items))).grandTotal)).toBe(100_000);
  }));

  it('goods delivered before PKP and billed after it carry no VAT', inPkpWorld(async (tx, w) => {
    await tx.companySettings.update({ where: { slug: 'default' }, data: { pkpSince: new Date(`${Y}-05-25`) } });
    const so = await order(w, [goods(w.item)], { date: `${Y}-05-26` });
    expect(vatOf(so)).toEqual({ [w.item.name]: [11, 'TAXABLE'] });
    const noteId = await shipOrder(w, so.id, so.items);
    expect((await billNote(w, noteId, { taxPct: 11 }, 400, `${Y}-05-27`)).code).toBe('VAT_NOT_PKP');
    expect(vatOf(await billNote(w, noteId, {}, 201, `${Y}-05-27`))).toEqual({ [w.item.name]: [0, 'TAXABLE'] });
  }));
});

d('Non PKP and no status', () => {
  it('Non PKP refuses 11% on every sales document and fills 0', inWorld(async (tx, w) => {
    await setCompanyVat(tx, Y, { taxStatus: 'NON_PKP' });
    await setItemVat(tx, w.item.id, 'TAXABLE');
    const taxed = [goods(w.item, { taxPct: 11 })];
    expect((await order(w, taxed, {}, 400)).code).toBe('VAT_NOT_PKP');
    expect((await order(w, [goods(w.item)], { taxPct: 11 }, 400)).code).toBe('VAT_NOT_PKP');
    for (const router of [quotationsRouter, proformaInvoicesRouter]) expect((await call(w, router, 'post', '/', doc(w, taxed), 400)).code).toBe('VAT_NOT_PKP');
    const service = { itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 1_000 };
    expect((await call(w, salesRouter, 'post', '/', { date: w.day, partyId: w.customer.id, items: [{ ...service, taxPct: 11 }] }, 400)).code).toBe('VAT_NOT_PKP');
    expect(Number((await call(w, salesRouter, 'post', '/', { date: w.day, partyId: w.customer.id, items: [service] }, 201)).grandTotal)).toBe(1_000);
    expect(vatOf(await order(w, [goods(w.item)]))).toEqual({ [w.item.name]: [0, 'TAXABLE'] });
  }));

  it('without a status the rates stay as sent, on exempt items too', inWorld(async (tx, w) => {
    await setCompanyVat(tx, Y, { taxStatus: null });
    await setItemVat(tx, w.item.id, 'EXEMPT');
    expect(Number((await order(w, [goods(w.item)])).grandTotal)).toBe(100_000);
    const so = await order(w, [goods(w.item)], { taxPct: 11 });
    expect([Number(so.grandTotal), Number(so.taxPct)]).toEqual([111_000, 11]);
    const noteId = await shipOrder(w, so.id, so.items);
    expect(Number((await billNote(w, noteId, { taxPct: 11 })).grandTotal)).toBe(111_000);
  }));

  it('without a status an order rate counts for a WAPU customer too', inWorld(async (tx, w) => {
    await setCompanyVat(tx, Y, { taxStatus: null });
    await tx.party.update({ where: { id: w.customer.id }, data: { isWapu: true } });
    const so = await order(w, [goods(w.item)], { taxPct: 11 });
    expect([Number(so.grandTotal), Number(so.taxPct)]).toEqual([111_000, 11]);
  }));

  it('an order from before step 12 keeps its rate when the item becomes exempt, sent or left out', inWorld(async (tx, w) => {
    const old = async () => {
      const so = await order(w, [goods(w.item)], { taxPct: 11 });
      await tx.salesOrderItem.updateMany({ where: { salesOrderId: so.id }, data: { taxPct: null, vatStatus: null } });
      return so;
    };
    const [draft, sentRate, noRate] = [await old(), await old(), await old()];
    await setCompanyVat(tx, Y, { taxStatus: 'PKP' });
    await setItemVat(tx, w.item.id, 'EXEMPT');
    const kept = { [w.item.name]: [11, null] };
    expect(vatOf(await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.item, { quantity: 20, taxPct: 11 })]), 200, draft.id))).toEqual(kept);
    expect(vatOf(await billNote(w, await shipOrder(w, sentRate.id, sentRate.items), { taxPct: 11 }))).toEqual(kept);
    expect(vatOf(await billNote(w, await shipOrder(w, noRate.id, noRate.items)))).toEqual(kept);
  }));

  it('an order from before step 12 with rate 0 gave no answer: its Invoice follows the item, as the accrual does', inWorld(async (tx, w) => {
    const so = await order(w, [goods(w.item)], { taxPct: 0 });
    await tx.salesOrderItem.updateMany({ where: { salesOrderId: so.id }, data: { taxPct: null, vatStatus: null } });
    await setCompanyVat(tx, Y, { taxStatus: 'PKP' });
    await setItemVat(tx, w.item.id, 'TAXABLE');
    expect(vatOf(await billNote(w, await shipOrder(w, so.id, so.items)))).toEqual({ [w.item.name]: [11, 'TAXABLE'] });
  }));

  it('an order from before step 12 follows its own rate, also after the company became PKP', inWorld(async (tx, w) => {
    const so = await order(w, [goods(w.item)], { taxPct: 11 });
    await tx.salesOrderItem.updateMany({ where: { salesOrderId: so.id }, data: { taxPct: null, vatStatus: null } });
    await setCompanyVat(tx, Y, { taxStatus: 'PKP', defaultPct: 12 });
    const old = await call(w, salesOrdersRouter, 'get', '/:id', undefined, 200, so.id);
    expect([Number(old.grandTotal), old.items[0].taxPct]).toEqual([111_000, null]);
    const noteId = await shipOrder(w, so.id, so.items);
    expect(vatOf(await billNote(w, noteId))).toEqual({ [w.item.name]: [11, null] });
  }));
});

d('Sales Order lines', () => {
  it('refuses goods at Rp0 on a new order; an old order that has them still opens and saves', inWorld(async (tx, w) => {
    for (const line of [goods(w.item, { rate: 0 }), goods(w.item, { discount: 100 })]) {
      const refused = await order(w, [line], {}, 400);
      expect(refused.code).toBe('SO_ZERO_PRICE');
      expect(refused.error).toContain('Sampel, Sumbangan atau Pengganti');
    }
    await order(w, [goods(w.item), { itemName: 'Bonus karung', quantity: 1, unit: 'pcs', rate: 0 }]);
    const so = await order(w, [goods(w.item)]);
    await tx.salesOrderItem.updateMany({ where: { salesOrderId: so.id }, data: { rate: 0, amount: 0 } });
    expect(Number((await call(w, salesOrdersRouter, 'get', '/:id', undefined, 200, so.id)).items[0].rate)).toBe(0);
    const edited = [goods(w.item, { rate: 0, quantity: 5 })];
    await call(w, salesOrdersRouter, 'put', '/:id', doc(w, edited), 200, so.id);
    expect((await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [...edited, goods(w.other, { rate: 0 })]), 400, so.id)).code).toBe('SO_ZERO_PRICE');
  }));

  it('refuses a Customer\'s consigned goods, on create and on edit', inWorld(async (tx, w) => {
    const so = await order(w, [goods(w.item)]);
    await tx.inventoryItem.update({ where: { id: w.other.id }, data: { consignmentOwnerId: w.customer.id, baseItemId: w.item.id } });
    expect((await order(w, [goods(w.other)], {}, 400)).code).toBe('ITEM_CONSIGNED');
    expect((await call(w, salesOrdersRouter, 'put', '/:id', doc(w, [goods(w.other)]), 400, so.id)).code).toBe('ITEM_CONSIGNED');
  }));

  it('a Surat Jalan made from the order refreshes its accrual once its lines are linked', inWorld(async (_tx, w) => {
    const so = await order(w, [goods(w.item), goods(w.other)]);
    accrual.linkedAt.length = 0;
    await shipOrder(w, so.id, so.items);
    expect(accrual.linkedAt.at(-1)).toBe(2);
  }));
});

d('consignment fee', () => {
  it('stores the return note of the same Customer and refuses another Surat Jalan', inWorld(async (tx, w) => {
    const fee = (consignmentReturnId: string) => ({ date: w.day, partyId: w.customer.id, consignmentReturnId, items: [{ itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 1_000 }] });
    const sale = await call(w, deliveryOrdersRouter, 'post', '/', { date: w.day, partyId: w.customer.id, items: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 1, unit: 'kg', warehouseId: w.warehouseA.id }] }, 201);
    expect((await call(w, salesRouter, 'post', '/', fee(sale.id), 400)).code).toBe('SI_CONSIGNMENT_RETURN_INVALID');
    await tx.deliveryOrder.update({ where: { id: sale.id }, data: { noteType: 'CONSIGNMENT_RETURN' } });
    expect((await call(w, salesRouter, 'post', '/', fee(sale.id), 201)).consignmentReturnId).toBe(sale.id);
  }));
});

d('month-end checks', () => {
  const fy = { gte: new Date(`${Y}-05-01`), lt: new Date(`${Y}-06-01`) } as CloseCheckYear;
  const run = async (tx: Tx) => Object.fromEntries(await Promise.all(salesVatChecks.yearClose.map(async (c) => {
    const { items } = await c.run(tx, fy);
    return [c.id, items.map((i) => i.label)] as const;
  })));

  it('asks for the company status, names items sold without one and Invoices at 0% of taxable goods', inWorld(async (tx, w) => {
    await setCompanyVat(tx, Y, { taxStatus: null });
    const so = await order(w, [goods(w.item), goods(w.other)]);
    const noteId = await shipOrder(w, so.id, so.items);
    expect(await run(tx)).toMatchObject({ 'vat-status-unset': [expect.any(String)], 'vat-item-status-missing': [], 'vat-taxable-zero': [] });

    await setCompanyVat(tx, Y, { taxStatus: 'PKP' });
    expect((await loadVatSettings(tx)).taxStatus).toBe('PKP');
    await setItemVat(tx, w.item.id, 'TAXABLE');
    const invoice = await billNote(w, noteId, { taxPct: 0 });
    expect(await run(tx)).toEqual({ 'vat-status-unset': [], 'vat-item-status-missing': [w.other.name], 'vat-taxable-zero': [invoice.invoiceNumber] });

    await tx.party.update({ where: { id: w.customer.id }, data: { isWapu: true } });
    expect((await run(tx))['vat-taxable-zero']).toEqual([]);
    await setCompanyVat(tx, Y, { taxStatus: 'NON_PKP' });
    expect(await run(tx)).toEqual({ 'vat-status-unset': [], 'vat-item-status-missing': [], 'vat-taxable-zero': [] });
  }));
});
