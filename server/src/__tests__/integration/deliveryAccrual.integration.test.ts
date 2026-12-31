/**
 * Month-end accrual of delivery notes without an Invoice (step 12, lane L6; rules 13, A1, A2, C1). Rollback
 * transaction, fiscal years 2692 and 2693, goods of 60.000 sold at 90.000 with 11% VAT:
 * - J3 and J4 by month: revenue, VAT and cost stay in the month of delivery and 1.2.6 ends at 0;
 * - a second run posts nothing; an edit after an active and after a voided pair keeps the history;
 * - a note without price or VAT answer is left out and listed, a note without cost stops the whole month;
 * - an old Invoice, a return and a cancel dated in an accrued month correct it; a locked month stays;
 * - Non PKP has no VAT line; accrual off does nothing; a missing next year is told;
 * - property: after random documents 1.2.6 equals the open pairs and the ledger equals the book.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { editDeliveryOrderInTx } from '../../services/deliveryOrderEdit';
import { priceDeliveryLines, setNotePricesInTx } from '../../services/deliveryPrices';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { billingShareOf, loadOrderBilling } from '../../services/salesOrderBilling';
import { checkMonthAccrual, runMonthAccrual } from '../../services/revenueAccrual';
import { activePairs, expectNothingUnbilled, inAccrualWorld, monthFigures, pairsOf, pricedNote, setToday, type AccrualWorld } from '../helpers/accrualWorld';
import { businessDay } from '../../utils/periodGuard';
import { expectBookInLedger } from '../helpers/deliveryCostWorld';
import { glBalance, invoiceDelivery } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2692;
const [NOV, DEC, JAN] = [`${Y}-11`, `${Y}-12`, `${Y + 1}-01`];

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

const inWorld = (fn: (tx: Tx, w: AccrualWorld) => Promise<void>, opts?: Parameters<typeof inAccrualWorld>[4]) => inAccrualWorld(prisma, state, Y, fn, opts);
const accrue = (w: AccrualWorld, month: string) => runMonthAccrual(txPrismaProxy(state), month, { actorId: w.userId });
const bill = (tx: Tx, w: AccrualWorld, day: string, note: { items: { id: string; quantity: unknown }[] }, qty: number) =>
  invoiceDelivery(tx, w, day, note as never, { rate: 90_000, taxPct: 11, qty });

async function orderedNote(tx: Tx, w: AccrualWorld, order: { taxPct?: number; potongan?: number; biayaLain?: number; line?: { taxPct?: number | null; vatStatus?: 'TAXABLE' | 'EXEMPT' }; qty?: number }) {
  const so = await tx.salesOrder.create({
    data: {
      soNumber: `SO-IT-${Date.now()}-${Math.random()}`, date: new Date(`${NOV}-05`), partyId: w.customer.id, subtotal: 9_000_000, taxPct: order.taxPct ?? 11,
      potongan: order.potongan ?? 0, biayaLain: order.biayaLain ?? 0, grandTotal: 9_990_000, fiscalYearId: w.fyId, createdBy: w.userId,
      items: { create: [{ inventoryItemId: w.item.id, itemName: w.item.name, quantity: 100, unit: 'kg', rate: 100_000, discount: 10, amount: 9_000_000, ...order.line }] },
    },
    include: { items: true },
  });
  const note = await pricedNote(tx, w, `${NOV}-20`, order.qty ?? 40, null);
  await tx.deliveryOrder.update({ where: { id: note.id }, data: { salesOrderId: so.id } });
  await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: note.id }, data: { salesOrderItemId: so.items[0].id } });
  return note;
}

const priced = async (tx: Tx, note: { items: { id: string; quantity: { toString(): string } }[] }) =>
  priceDeliveryLines(tx, note.items.map((l) => ({ deliveryOrderItemId: l.id, quantity: l.quantity as never })));

d('delivery line prices', () => {
  it('takes the order line with its share of the header first, VAT before the header discount', () => inWorld(async (tx, w) => {
    const [line] = await priced(tx, await orderedNote(tx, w, { potongan: 900_000, biayaLain: 90_000 }));
    // 40 x 100.000 less 10% = 3.600.000; 40% of 810.000 less.
    expect(line).toMatchObject({ priceSource: 'SALES_ORDER', problem: null, vatStatus: 'TAXABLE', revenueAccountId: w.sales });
    expect([line.netAmount, line.vatBase, line.vatPct, line.vatAmount].map(Number)).toEqual([3_276_000, 3_600_000, 11, 396_000]);
  }));

  it('takes the price of the note, and never guesses', () => inWorld(async (tx, w) => {
    const [line] = await priced(tx, await pricedNote(tx, w, `${NOV}-20`, 40));
    expect([line.priceSource, Number(line.netAmount), Number(line.vatAmount)]).toEqual(['NOTE', 3_600_000, 396_000]);
    const [missing] = await priced(tx, await pricedNote(tx, w, `${NOV}-20`, 40, null));
    expect(missing).toMatchObject({ priceSource: null, problem: 'DO_PRICE_MISSING', price: null });
  }));

  it('takes the header share left by earlier Invoices, as the Invoice prefill does; an Invoice of a later month does not count yet', () => inWorld(async (tx, w) => {
    const note = await orderedNote(tx, w, { potongan: 900_000, qty: 100 });
    const { salesOrderId } = await tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } });
    const rest = [{ deliveryOrderItemId: note.items[0].id, quantity: new Decimal(40) }];
    // The first Invoice of 60 takes the whole header discount, so the last 40 have none.
    await invoiceDelivery(tx, w, `${DEC}-02`, note as never, { rate: 90_000, taxPct: 11, qty: 60, potongan: 900_000 });
    const order = (await loadOrderBilling(tx, [salesOrderId])).get(salesOrderId!)!;
    const line = await tx.deliveryOrderItem.findUniqueOrThrow({ where: { id: note.items[0].id }, include: { salesOrderItem: true } });
    const prefill = billingShareOf(order, [{ quantity: 40, salesOrderItem: line.salesOrderItem }]);
    const [now] = await priceDeliveryLines(tx, rest);
    expect(Number(now.netAmount)).toBe(3_600_000);
    expect(prefill.potongan).toBe(0);
    const [november] = await priceDeliveryLines(tx, rest, { upTo: `${NOV}-30` });
    expect(Number(november.netAmount)).toBe(3_240_000);
    expect(await accrue(w, NOV)).toMatchObject({ refused: [] });
    expect((await activePairs(tx, note.id))[0]).toMatch(/ 8100000 990000$/);
  }));

  it('asks for the VAT answer at a PKP company; 0 on the line is an answer, 0 on the order is not', () => inWorld(async (tx, w) => {
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: null } });
    const problem = async (order: Parameters<typeof orderedNote>[2]) => (await priced(tx, await orderedNote(tx, w, order)))[0].problem;
    expect(await problem({ taxPct: 0 })).toBe('DO_VAT_MISSING');
    expect(await problem({ taxPct: 11 })).toBeNull();
    expect(await problem({ taxPct: 0, line: { taxPct: 0 } })).toBeNull();
    expect(await problem({ taxPct: 0, line: { vatStatus: 'EXEMPT' } })).toBeNull();
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
    // The answer is the item's: 40 x 90.000 at the company's 11%, not the 0 of the order.
    const [answered] = await priced(tx, await orderedNote(tx, w, { taxPct: 0 }));
    expect([answered.problem, Number(answered.vatPct), Number(answered.vatAmount)]).toEqual([null, 11, 396_000]);
    await tx.companySettings.updateMany({ data: { defaultVatPct: null } });
    expect((await priced(tx, await pricedNote(tx, w, `${NOV}-20`, 1)))[0].problem).toBe('DO_VAT_MISSING');
  }));
});

d('VAT of a note line, as on its Invoice', () => {
  const vatOn = async (tx: Tx, note: Parameters<typeof priced>[1]) => (await priced(tx, note)).map((l) => [l.problem, Number(l.vatPct), Number(l.vatAmount)])[0];

  it('a WAPU Customer is accrued without VAT unless the order or the note names a rate', () => inWorld(async (tx, w) => {
    await tx.party.update({ where: { id: w.customer.id }, data: { isWapu: true } });
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 0`]);
    expect(await vatOn(tx, await orderedNote(tx, w, { taxPct: 0 }))).toEqual([null, 0, 0]);
    expect(await vatOn(tx, await orderedNote(tx, w, { taxPct: 11 }))).toEqual([null, 11, 396_000]);
    await setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: note.items[0].id, price: 90_000, taxPct: 11 }], w.userId);
    expect(await vatOn(tx, note)).toEqual([null, 11, 396_000]);
  }));

  it('the 0 of an order made while the company was not PKP is no rate', () => inWorld(async (tx, w) => {
    const note = await orderedNote(tx, w, { taxPct: 0, line: { taxPct: 0 } });
    expect(await vatOn(tx, note)).toEqual([null, 0, 0]);
    await tx.companySettings.updateMany({ data: { pkpSince: new Date(`${NOV}-10`) } });
    expect(await vatOn(tx, note)).toEqual([null, 11, 396_000]);
  }));
});

d('month-end accrual', () => {
  it('J3: a rest is accrued in November and billed in December', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await bill(tx, w, `${NOV}-25`, note, 60);
    expect(await activePairs(tx, note.id)).toEqual([]);
    setToday(`${DEC}-01`);
    expect(await accrue(w, NOV)).toEqual({ posted: 1, refused: [] });
    expect(await monthFigures(tx, w, NOV)).toEqual({ revenue: 9_000_000, vat: 990_000, cogs: 6_000_000, unbilled: 3_996_000 });
    const [pair] = await pairsOf(tx, note.id);
    expect(pair.accrualJournal).toMatchObject({ entryNumber: `JV-AKR-${note.doNumber}-${Y}11-1`, sourceType: 'SYSTEM_DOC' });
    expect(pair.reversalJournal.entryNumber).toBe(`JV-AKR-${note.doNumber}-${Y}11-1-B`);
    expect(pair.lines.map((l) => [l.itemName, Number(l.quantity), Number(l.netAmount), Number(l.vatPct), l.vatStatus])).toEqual([[w.item.name, 40, 3_600_000, 11, 'TAXABLE']]);
    await bill(tx, w, `${DEC}-05`, note, 40);
    expect(await monthFigures(tx, w, NOV)).toMatchObject({ revenue: 9_000_000, vat: 990_000, unbilled: 3_996_000 });
    expect(await monthFigures(tx, w, DEC)).toEqual({ revenue: 0, vat: 0, cogs: 0, unbilled: 0 });
  }, { today: `${NOV}-26` }));

  it('J4: still not billed in December, the revenue stays in November', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await bill(tx, w, `${NOV}-25`, note, 60);
    setToday(`${DEC}-01`);
    await accrue(w, NOV);
    setToday(`${Y + 1}-01-04`);
    await accrue(w, DEC);
    expect(await monthFigures(tx, w, NOV)).toMatchObject({ revenue: 9_000_000, vat: 990_000 });
    expect(await monthFigures(tx, w, DEC)).toEqual({ revenue: 0, vat: 0, cogs: 0, unbilled: 3_996_000 });
    expect(await monthFigures(tx, w, JAN)).toEqual({ revenue: -3_600_000, vat: -396_000, cogs: 0, unbilled: 0 });
  }, { today: `${NOV}-26` }));

  it('posts one pair however often it runs, and none for a month that is not over', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    expect(await accrue(w, DEC)).toEqual({ posted: 0, refused: [] });
    await accrue(w, NOV);
    expect(await accrue(w, NOV)).toEqual({ posted: 0, refused: [] });
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`]);
    expect(await checkMonthAccrual(tx, NOV)).toEqual([]);
  }));

  it('an edit after an active and after a voided pair keeps the history', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    await accrue(w, NOV);
    const edit = (quantity: number) => editDeliveryOrderInTx(tx, note.id, {
      date: `${NOV}-20`, partyId: w.customer.id, items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity, unit: 'kg' }],
    }, w.userId);
    await edit(30);
    await edit(20);
    expect((await pairsOf(tx, note.id)).map((p) => [p.seq, p.status, Number(p.net), p.lines.length, p.accrualJournal.status])).toEqual([
      [1, 'Voided', 3_600_000, 1, 'Cancelled'], [2, 'Voided', 2_700_000, 1, 'Cancelled'], [3, 'Active', 1_800_000, 1, 'Submitted'],
    ]);
    await cancelDeliveryOrderInTx(tx, note.id, w.userId);
    expect(await activePairs(tx, note.id)).toEqual([]);
    expect(await monthFigures(tx, w, NOV)).toEqual({ revenue: 0, vat: 0, cogs: 0, unbilled: 0 });
  }));

  it('J13, J16: a backdated note, Invoice and Invoice cancel correct an accrued month at once', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-28`, 10);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 900000 99000`]);
    const invoice = await bill(tx, w, `${NOV}-30`, note, 4);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #2 540000 59400`]);
    await cancelSalesInvoiceInTx(tx, invoice.id);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #3 900000 99000`]);
    expect(await monthFigures(tx, w, NOV)).toMatchObject({ revenue: 900_000, vat: 99_000 });
  }));

  it('leaves out and lists a note without price or VAT answer, and accrues the others', () => inWorld(async (tx, w) => {
    const [ok, bare] = [await pricedNote(tx, w, `${NOV}-20`, 1), await pricedNote(tx, w, `${NOV}-21`, 1, null)];
    const result = await accrue(w, NOV);
    expect(result.posted).toBe(0);
    expect(result.refused.map((r) => [r.code, r.doNumber])).toEqual([['DO_PRICE_MISSING', bare.doNumber]]);
    expect(await activePairs(tx, ok.id)).toHaveLength(1);
    expect((await checkMonthAccrual(tx, NOV)).map((r) => r.code)).toEqual(['DO_PRICE_MISSING']);
    await setNotePricesInTx(tx, bare.id, [{ deliveryOrderItemId: bare.items[0].id, price: 90_000 }], w.userId);
    expect(await activePairs(tx, bare.id)).toHaveLength(1);
    expect(await checkMonthAccrual(tx, NOV)).toEqual([]);
    await setNotePricesInTx(tx, bare.id, [{ deliveryOrderItemId: bare.items[0].id, price: null }], w.userId);
    expect(await activePairs(tx, bare.id)).toEqual([]);
  }));

  it('accrues nothing of a month while the cost of one note is missing', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 1);
    const late = await pricedNote(tx, w, `${NOV}-21`, 1);
    await tx.deliveryAccrual.deleteMany({});
    await tx.deliveryOrder.update({ where: { id: late.id }, data: { costPostedBy: null, cogsJournalId: null } });
    const result = await accrue(w, NOV);
    expect([result.posted, result.refused.map((r) => [r.code, r.doNumber])]).toEqual([0, [['DO_COST_PENDING', late.doNumber]]]);
    expect(await activePairs(tx, note.id)).toEqual([]);
    expect((await checkMonthAccrual(tx, NOV)).map((r) => r.code)).toContain('DO_COST_PENDING');
  }));

  it('tells that the next fiscal year is missing', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${DEC}-20`, 1);
    expect((await accrue(w, DEC)).refused.map((r) => [r.code, r.deliveryOrderId])).toEqual([['FISCAL_YEAR_MISSING', null]]);
    expect(await activePairs(tx, note.id)).toEqual([]);
  }, { today: `${Y + 1}-01-04`, nextYear: false }));

  it('leaves a locked month as it is', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    await tx.periodLock.updateMany({ data: { lockDate: new Date(`${NOV}-30`) } });
    await setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: note.items[0].id, price: 95_000 }], w.userId);
    expect(await accrue(w, NOV)).toEqual({ posted: 0, refused: [] });
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 396000`]);
    expect((await checkMonthAccrual(tx, NOV)).map((r) => r.code)).toEqual(['ACCRUAL_STALE']);
  }));

  it('a December change in a reopened year adds a delta pair, reversed on the first open day; January is untouched', () => inWorld(async (tx, w) => {
    const FEB = `${Y + 1}-02`;
    const note = await pricedNote(tx, w, `${DEC}-20`, 40, null);
    const setPrice = (price: number) => setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: note.items[0].id, price }], w.userId);
    await setPrice(90_000);
    expect(await activePairs(tx, note.id)).toEqual([`${DEC} #1 3600000 396000`, `${JAN} #1 3600000 396000`]);
    const january = await monthFigures(tx, w, JAN);
    await tx.periodLock.updateMany({ data: { lockDate: new Date(`${JAN}-31`) } });
    await tx.fiscalYear.update({
      where: { id: w.fyId }, data: { reopenedFrom: new Date(`${DEC}-01`), reopenedUntilDay: new Date(`${DEC}-31`), reopenDeadline: new Date(`${Y + 1}-06-30`) },
    });

    await setPrice(100_000);
    expect(await activePairs(tx, note.id)).toEqual([`${DEC} #1 3600000 396000`, `${DEC} #2 400000 44000`, `${JAN} #1 3600000 396000`]);
    const delta = (await pairsOf(tx, note.id)).find((p) => p.seq === 2)!;
    expect([delta.accrualJournal.date, delta.reversalJournal.date].map(businessDay)).toEqual([`${DEC}-31`, `${FEB}-01`]);
    expect(await monthFigures(tx, w, DEC)).toMatchObject({ revenue: 4_000_000, vat: 440_000 });
    expect(await monthFigures(tx, w, JAN)).toEqual({ ...january, unbilled: january.unbilled + 444_000 });
    expect(await monthFigures(tx, w, FEB)).toMatchObject({ revenue: -4_000_000, vat: -440_000, unbilled: 0 });
    expect(await checkMonthAccrual(tx, DEC)).toEqual([]);

    expect(await accrue(w, DEC)).toEqual({ posted: 0, refused: [] });
    await setPrice(80_000);
    expect((await activePairs(tx, note.id)).filter((p) => p.startsWith(DEC))).toEqual([`${DEC} #1 3600000 396000`, `${DEC} #2 400000 44000`, `${DEC} #3 -800000 -88000`]);
    expect(await monthFigures(tx, w, DEC)).toMatchObject({ revenue: 3_200_000, vat: 352_000 });
    await expectBookInLedger(tx, w);
  }, { today: `${Y + 1}-02-05` }));

  it('has no VAT line at a Non PKP company, and does nothing while it is off', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    expect(await activePairs(tx, note.id)).toEqual([`${NOV} #1 3600000 0`]);
    expect(await monthFigures(tx, w, NOV)).toMatchObject({ revenue: 3_600_000, vat: 0, unbilled: 3_600_000 });
    await tx.companySettings.updateMany({ data: { deliveryAccrualFrom: null } });
    expect(await activePairs(tx, (await pricedNote(tx, w, `${NOV}-20`, 1)).id)).toEqual([]);
    expect(await checkMonthAccrual(tx, NOV)).toEqual([]);
  }, { taxStatus: 'NON_PKP' }));

  it('property: 1.2.6 equals the pairs in force and the ledger equals the book', () => inWorld(async (tx, w) => {
    // Fixed steps of a small generator, so a failure can be run again.
    const pick = ((seed) => (n: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; })(20_261_231);
    const notes: Awaited<ReturnType<typeof pricedNote>>[] = [];
    for (let i = 0; i < 12; i += 1) {
      const day = `${pick(2) ? NOV : DEC}-${10 + pick(15)}`;
      const note = await pricedNote(tx, w, day, 10 + pick(20), 10_000 + pick(90_000) + pick(100) / 100);
      notes.push(note);
      if (pick(3) === 0) await bill(tx, w, `${day.slice(0, 7)}-28`, note, 1 + pick(9));
      if (pick(4) === 0) await cancelDeliveryOrderInTx(tx, notes[pick(notes.length)].id, w.userId).catch(() => undefined);
    }
    for (const month of [NOV, DEC]) expect((await accrue(w, month)).refused).toEqual([]);
    for (const month of [NOV, DEC]) {
      const { _sum } = await tx.deliveryAccrual.aggregate({ where: { status: 'Active', month: new Date(`${month}-01`) }, _sum: { net: true, vat: true } });
      expect((await monthFigures(tx, w, month)).unbilled).toBeCloseTo(Number(_sum.net ?? 0) + Number(_sum.vat ?? 0), 2);
      expect(await checkMonthAccrual(tx, month)).toEqual([]);
    }
    await expectNothingUnbilled(tx, w);
    await expectBookInLedger(tx, w);
    expect(Number(await glBalance(tx, w.unbilled))).toBe(0);
  }, { today: `${Y + 1}-01-04` }));
});
