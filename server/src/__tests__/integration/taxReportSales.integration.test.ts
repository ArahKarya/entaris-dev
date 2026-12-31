/**
 * Output PPN in the tax report (step 12, lane L12; design-vat S1 to S6, plan section 1.4 rule 6). Rollback
 * transactions, fiscal years 2680 and 2681, documents and accruals through the real services. After every
 * scenario: report plus manual journals = 2.2.1, in every month.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import taxRouter from '../../routes/tax';
import { closeDeliveryRestInTx, reopenDeliveryRestInTx, type RestCloseKind } from '../../services/deliveryClose';
import type { NoteType } from '../../services/deliveryCost';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { setNotePricesInTx } from '../../services/deliveryPrices';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { runMonthAccrual } from '../../services/revenueAccrual';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { activePairs, inAccrualWorld, pricedNote, setToday, type AccrualWorld } from '../helpers/accrualWorld';
import { createCapUser } from '../helpers/rbacFixture';
import { invoiceDelivery } from '../helpers/salesFlowFixture';
import { expectAgrees, manualJournal, taxReport, taxRows } from '../helpers/taxReportFixture';
import { STEP12_CLOSE_CHECKS } from '../../services/step12Checks';
import { VAT_REPORT_VS_LEDGER } from '../../services/step12Checks/taxReportChecks';
import type { CloseCheckYear } from '../../services/fiscalYearCloseTypes';
import { businessMonthRange } from '../../utils/businessDate';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2680;
const [NOV, DEC, JAN, FEB] = [`${Y}-11`, `${Y}-12`, `${Y + 1}-01`, `${Y + 1}-02`];
const MONTHS = [NOV, DEC, JAN, FEB];
const REASON = 'kesepakatan dengan Customer';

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

type Options = Parameters<typeof inAccrualWorld>[4];
const inWorld = (fn: (tx: Tx, w: AccrualWorld) => Promise<void>, opts: Options = {}) => inAccrualWorld(prisma, state, Y, fn, { today: `${DEC}-05`, ...opts });
/** Every month that is over is accrued, as the daily job does. */
async function goTo(w: AccrualWorld, day: string) {
  setToday(day);
  for (const month of MONTHS) await runMonthAccrual(txPrismaProxy(state), month, { actorId: w.userId });
}
type Note = Awaited<ReturnType<typeof pricedNote>>;
const bill = (tx: Tx, w: AccrualWorld, day: string, note: Note, rate: number, qty?: number) => invoiceDelivery(tx, w, day, note, { rate, qty, taxPct: 11 });
const report = (tx: Tx) => taxReport(tx, `${NOV}-01`, `${FEB}-28`);
/** Output PPN per month, after checking it with the ledger. */
async function vat(tx: Tx, w: AccrualWorld): Promise<number[]> {
  const body = await report(tx);
  await expectAgrees(tx, body, MONTHS, { output: w.taxOutput });
  return MONTHS.map((m) => body.months.find((r) => r.month === m)?.ppnKeluaran ?? 0);
}
const kinds = async (tx: Tx, month: string) => (await taxRows(tx, `${month}-01`, `${month}-28`)).rows.map((r) => [r.kind, r.day, r.base, r.vat]);

d('tax report: the month of the delivery (C1)', () => {
  it('S1 delivered in November, billed in December: PPN 1.100.000 in November, 0 in December', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100, 100_000);
    await goTo(w, `${DEC}-05`);
    const invoice = await bill(tx, w, `${DEC}-05`, note, 100_000);
    expect(await vat(tx, w)).toEqual([1_100_000, 0, 0, 0]);
    const { rows } = await taxRows(tx, `${NOV}-01`, `${NOV}-30`);
    expect(rows).toEqual([expect.objectContaining({ kind: 'DELIVERY_ACCRUAL', day: `${NOV}-30`, number: note.doNumber, base: 10_000_000, vat: 1_100_000 })]);
    expect(await kinds(tx, DEC)).toEqual([['DELIVERY_ACCRUAL_BACK', `${DEC}-01`, -10_000_000, -1_100_000], ['INVOICE', `${DEC}-05`, 10_000_000, 1_100_000]]);
    // A cancelled Invoice is no event any more; the delivery is due again.
    await cancelSalesInvoiceInTx(tx, invoice.id);
    expect(await vat(tx, w)).toEqual([1_100_000, -1_100_000, 0, 0]);
    await goTo(w, `${JAN}-05`);
    expect(await vat(tx, w)).toEqual([1_100_000, 0, -1_100_000, 0]);
  }));

  it('S2 billed at another price: the difference of 22.000 is in the month of the Invoice', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100, 100_000);
    await goTo(w, `${DEC}-05`);
    await bill(tx, w, `${DEC}-05`, note, 102_000);
    expect(await vat(tx, w)).toEqual([1_100_000, 22_000, 0, 0]);
  }));

  it('S3 billed only in January: November alone', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100, 100_000);
    await goTo(w, `${JAN}-05`);
    await bill(tx, w, `${JAN}-05`, note, 100_000);
    expect(await vat(tx, w)).toEqual([1_100_000, 0, 0, 0]);
  }));

  it('S4 delivered and billed in one month: that month, without an accrual', () => inWorld(async (tx, w) => {
    await bill(tx, w, `${NOV}-25`, await pricedNote(tx, w, `${NOV}-20`, 100, 100_000), 100_000);
    await goTo(w, `${DEC}-05`);
    expect(await vat(tx, w)).toEqual([1_100_000, 0, 0, 0]);
    expect(await kinds(tx, NOV)).toEqual([['INVOICE', `${NOV}-25`, 10_000_000, 1_100_000]]);
  }));

  it('a range counts only its own days; the time zone is that of the business', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100, 100_000);
    const invoice = await bill(tx, w, `${NOV}-25`, note, 100_000);
    // 23:30 on 30 November in Jakarta, 1 December nowhere but in a server further east.
    await tx.salesInvoice.update({ where: { id: invoice.id }, data: { date: new Date(`${NOV}-30T16:30:00.000Z`) } });
    expect((await taxReport(tx, `${NOV}-30`, `${NOV}-30`)).totals.ppnKeluaran).toBe(1_100_000);
    expect((await taxReport(tx, `${DEC}-01`, `${DEC}-31`)).totals.ppnKeluaran).toBe(0);
  }));
});

d('tax report: returns, goods given away and closed rests', () => {
  const billedOne = async (tx: Tx, w: AccrualWorld) => bill(tx, w, `${NOV}-25`, await pricedNote(tx, w, `${NOV}-20`, 100, 100_000), 100_000);
  const giveBack = async (tx: Tx, w: AccrualWorld, invoice: { id: string; items: { id: string }[] }, day: string) => (await submitSalesReturnInTx(tx, {
    salesInvoiceId: invoice.id, date: day, buyerNoteNumber: 'NR-77/2680', items: [{ salesInvoiceItemId: invoice.items[0].id, quantity: 10 }],
  }, w.userId))!;

  it('S5 1.100.000 with a return of 110.000 in the same month is 990.000, with the number of the return', () => inWorld(async (tx, w) => {
    const invoice = await billedOne(tx, w);
    const ret = await giveBack(tx, w, invoice, `${NOV}-27`);
    expect(await vat(tx, w)).toEqual([990_000, 0, 0, 0]);
    const { rows } = await taxRows(tx, `${NOV}-01`, `${NOV}-30`);
    expect(rows.find((r) => r.kind === 'SALES_RETURN')).toMatchObject({
      number: ret.returnNumber, buyerNoteNumber: 'NR-77/2680', sourceNumber: invoice.invoiceNumber, day: `${NOV}-27`, base: -1_000_000, vat: -110_000,
    });
  }));

  it('S5 a return a month later is negative there and leaves the first month alone', () => inWorld(async (tx, w) => {
    await giveBack(tx, w, await billedOne(tx, w), `${DEC}-03`);
    expect(await vat(tx, w)).toEqual([1_100_000, -110_000, 0, 0]);
  }));

  it('S6 goods given away: PPN on the cost for each type, and back with a return', () => inWorld(async (tx, w) => {
    const give = (noteType: NoteType) => submitDeliveryOrderInTx(tx, {
      date: `${NOV}-10`, partyId: w.customer.id, noteType,
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 10, unit: 'kg' }],
    }, w.userId);
    const [sample] = [await give('SAMPLE'), await give('DONATION'), await give('REPLACEMENT')];
    expect(await vat(tx, w)).toEqual([198_000, 0, 0, 0]);
    expect(await kinds(tx, NOV)).toEqual(Array(3).fill(['FREE_GOODS', `${NOV}-10`, 600_000, 66_000]));
    const ret = (await submitSalesReturnInTx(tx, { deliveryOrderId: sample.id, date: `${DEC}-03`, items: [{ deliveryOrderItemId: sample.items[0].id, quantity: 5 }] }, w.userId))!;
    expect(await vat(tx, w)).toEqual([198_000, -33_000, 0, 0]);
    expect((await taxRows(tx, `${DEC}-01`, `${DEC}-31`)).rows).toEqual([
      expect.objectContaining({ kind: 'SALES_RETURN', number: ret.returnNumber, sourceNumber: sample.doNumber, base: -300_000, vat: -33_000 }),
    ]);
  }));

  it('S6 no PPN on goods given away at a Non PKP company', () => inWorld(async (tx, w) => {
    await submitDeliveryOrderInTx(tx, {
      date: `${NOV}-10`, partyId: w.customer.id, noteType: 'SAMPLE',
      items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouseA.id, itemName: w.item.name, quantity: 10, unit: 'kg' }],
    }, w.userId);
    expect(await vat(tx, w)).toEqual([0, 0, 0, 0]);
  }, { taxStatus: 'NON_PKP' }));

  it('a return of a sale before its Invoice changes the accrual and is no event of its own', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100, 100_000);
    await goTo(w, `${DEC}-05`);
    await submitSalesReturnInTx(tx, { deliveryOrderId: note.id, date: `${DEC}-04`, items: [{ deliveryOrderItemId: note.items[0].id, quantity: 10 }] }, w.userId);
    await goTo(w, `${JAN}-05`);
    expect(await vat(tx, w)).toEqual([1_100_000, -110_000, -990_000, 0]);
    expect((await kinds(tx, DEC)).map(([kind]) => kind)).not.toContain('SALES_RETURN');
  }));

  const closed = async (tx: Tx, w: AccrualWorld, kind: RestCloseKind) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    setToday(`${DEC}-10`);
    return closeDeliveryRestInTx(tx, { deliveryOrderId: note.id, kind, reason: REASON, day: `${DEC}-10` }, w.userId);
  };

  it('a rest closed as not charged keeps its PPN in November, one closed as short gives it back in December', async () => {
    await inWorld(async (tx, w) => {
      await closed(tx, w, 'NOT_CHARGED');
      await goTo(w, `${JAN}-05`);
      expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
      expect(await kinds(tx, DEC)).toEqual([['DELIVERY_ACCRUAL_BACK', `${DEC}-01`, -3_600_000, -396_000], ['REST_NOT_CHARGED', `${DEC}-10`, null, 396_000]]);
    });
    await inWorld(async (tx, w) => {
      await closed(tx, w, 'SHORT');
      await goTo(w, `${JAN}-05`);
      expect(await vat(tx, w)).toEqual([396_000, -396_000, 0, 0]);
    });
  });

  it('reopened in February: 396.000 in all, all of it in November', () => inWorld(async (tx, w) => {
    const { closureId } = await closed(tx, w, 'NOT_CHARGED');
    await goTo(w, `${FEB}-05`);
    await reopenDeliveryRestInTx(tx, { closureId, reason: REASON, day: `${FEB}-05` }, w.userId);
    expect(await kinds(tx, FEB)).toEqual([['REST_REOPENED', `${FEB}-05`, null, -396_000]]);
    await goTo(w, `${Y + 1}-03-02`);
    expect(await vat(tx, w)).toEqual([396_000, 0, 0, 0]);
  }));

  it('reopened in the month of the closing: the voided journal is no event', () => inWorld(async (tx, w) => {
    const { closureId } = await closed(tx, w, 'NOT_CHARGED');
    await reopenDeliveryRestInTx(tx, { closureId, reason: REASON, day: `${DEC}-10` }, w.userId);
    expect(await vat(tx, w)).toEqual([396_000, -396_000, 0, 0]);
  }));

  it('a delta pair in a reopened year counts in December and on its own reversal day', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${DEC}-20`, 40, null);
    const setPrice = (price: number) => setNotePricesInTx(tx, note.id, [{ deliveryOrderItemId: note.items[0].id, price }], w.userId);
    await setPrice(90_000);
    await tx.periodLock.updateMany({ data: { lockDate: new Date(`${JAN}-31`) } });
    await tx.fiscalYear.update({
      where: { id: w.fyId }, data: { reopenedFrom: new Date(`${DEC}-01`), reopenedUntilDay: new Date(`${DEC}-31`), reopenDeadline: new Date(`${Y + 1}-06-30`) },
    });
    await setPrice(100_000);
    expect(await activePairs(tx, note.id)).toContain(`${DEC} #2 400000 44000`);
    expect(await vat(tx, w)).toEqual([0, 440_000, 0, -440_000]);
  }, { today: `${FEB}-05` }));
});

d('tax report: beside the events', () => {
  it('J3 the PPN of an asset sold is a manual journal: shown on its own, not in the total, and the check still holds', () => inWorld(async (tx, w) => {
    await bill(tx, w, `${NOV}-25`, await pricedNote(tx, w, `${NOV}-20`, 100, 100_000), 100_000);
    const { journal } = await manualJournal(tx, w.userId, `${NOV}-28`, w.ar, w.taxOutput, 1_650_000);
    await manualJournal(tx, w.userId, `${DEC}-02`, w.taxOutput, w.ar, 2_750_000, { sourceType: 'CASH_BOOK' });
    expect(await vat(tx, w)).toEqual([1_100_000, 0, 0, 0]);
    const body = await report(tx);
    expect(body.months.map((m) => [m.month, m.jurnalManual.keluaran])).toEqual([[NOV, 1_650_000], [DEC, -2_750_000]]);
    expect(body.totals).toMatchObject({ ppnKeluaran: 1_100_000, jurnalManual: { keluaran: -1_100_000, masukan: 0 } });
    expect((await taxRows(tx, `${NOV}-01`, `${NOV}-30`)).manualJournals).toEqual([expect.objectContaining({ side: 'output', number: journal.entryNumber, amount: 1_650_000 })]);
  }));

  it('a journal without a source counts as manual only with a manual number; any other one is a difference', () => inWorld(async (tx, w) => {
    const manual = await manualJournal(tx, w.userId, `${NOV}-28`, w.ar, w.taxOutput, 1_000);
    const unknown = await manualJournal(tx, w.userId, `${NOV}-28`, w.ar, w.taxOutput, 500, { sourceType: 'SYSTEM_DOC' });
    await tx.journalEntry.update({ where: { id: manual.journal.id }, data: { sourceType: null } });
    await tx.journalEntry.update({ where: { id: unknown.journal.id }, data: { sourceType: null, entryNumber: 'JV-SI-IT-CORR-PPN' } });
    const [row] = (await report(tx)).months;
    expect(row).toMatchObject({ month: NOV, ppnKeluaran: 0, jurnalManual: { keluaran: 1_000 }, selisihBukuBesar: { keluaran: -500, masukan: 0 } });
  }));

  it('the month-end and year-close warning names a month whose report and ledger differ, and is quiet when they agree', () => inWorld(async (tx, w) => {
    const check = STEP12_CLOSE_CHECKS.find((c) => c.id === VAT_REPORT_VS_LEDGER)!;
    const { firstDay, lastDay, gte, lt } = businessMonthRange(Y, 11);
    const nov = { startDay: firstDay, endDay: lastDay, gte, lt } as CloseCheckYear;
    await bill(tx, w, `${NOV}-25`, await pricedNote(tx, w, `${NOV}-20`, 100, 100_000), 100_000);
    await manualJournal(tx, w.userId, `${NOV}-28`, w.ar, w.taxOutput, 1_000);
    expect(check.severity).toBe('warn');
    expect(await check.run(tx, nov)).toEqual({ count: 0, items: [] });
    const unknown = await manualJournal(tx, w.userId, `${NOV}-28`, w.ar, w.taxOutput, 500, { sourceType: 'SYSTEM_DOC' });
    await tx.journalEntry.update({ where: { id: unknown.journal.id }, data: { sourceType: null, entryNumber: 'JV-SI-IT-CORR-PPN' } });
    const accounts = await tx.account.findUniqueOrThrow({ where: { id: w.taxOutput }, select: { accountNumber: true } });
    expect(await check.run(tx, nov)).toEqual({ count: 1, items: [{ key: `${NOV}:output`, kind: 'Account', label: accounts.accountNumber, date: lastDay, amount: '-500.00' }] });
  }));

  it('after a remap the documents from before it still agree', () => inWorld(async (tx, w) => {
    await bill(tx, w, `${NOV}-25`, await pricedNote(tx, w, `${NOV}-20`, 100, 100_000), 100_000);
    const next = await tx.account.create({ data: { name: 'IT PPN baru', accountNumber: `IT-PPN-${Date.now()}`, accountType: 'LIABILITY', rootType: 'LIABILITY' } });
    await tx.systemAccountMapping.updateMany({ where: { role: 'TAX_OUTPUT' }, data: { accountId: next.id } });
    await tx.systemAccountRoleMove.create({ data: { role: 'TAX_OUTPUT', fromAccountId: w.taxOutput, toAccountId: next.id, movedBy: w.userId } as never });
    await manualJournal(tx, w.userId, `${DEC}-01`, w.taxOutput, next.id, 1_100_000, { sourceType: 'SYSTEM_DOC' });
    const body = await report(tx);
    expect(body.months).toEqual([expect.objectContaining({ month: NOV, ppnKeluaran: 1_100_000, selisihBukuBesar: { keluaran: 0, masukan: 0 } }),
      expect.objectContaining({ month: DEC, ppnKeluaran: 0, selisihBukuBesar: { keluaran: 0, masukan: 0 } })]);
  }));

  it('exempt and not taxable sales are totals of their own, less their returns, and not counted twice over the accrual', () => inWorld(async (tx, w) => {
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'EXEMPT' } });
    const note = await pricedNote(tx, w, `${NOV}-20`, 100, 100_000);
    await goTo(w, `${DEC}-05`);
    expect((await taxReport(tx, `${NOV}-01`, `${NOV}-30`)).tanpaPpn).toEqual({ dibebaskan: 10_000_000, tidakKena: 0 });
    const invoice = await invoiceDelivery(tx, w, `${DEC}-05`, note, { rate: 100_000 });
    await submitSalesReturnInTx(tx, { salesInvoiceId: invoice.id, date: `${DEC}-06`, items: [{ salesInvoiceItemId: invoice.items[0].id, quantity: 10 }] }, w.userId);
    expect((await report(tx)).tanpaPpn).toEqual({ dibebaskan: 9_000_000, tidakKena: 0 });
    expect(await vat(tx, w)).toEqual([0, 0, 0, 0]);
  }));

  it('the running month names the PPN of deliveries still to be booked, and those whose PPN is not known', () => inWorld(async (tx, w) => {
    await pricedNote(tx, w, `${NOV}-20`, 40);
    expect((await report(tx)).belumDiakrual).toEqual([{ month: NOV, notes: 1, vat: 396_000, unknown: 0 }]);
    await pricedNote(tx, w, `${NOV}-21`, 1, null);
    expect((await report(tx)).belumDiakrual).toEqual([{ month: NOV, notes: 1, vat: 396_000, unknown: 1 }]);
    expect((await taxReport(tx, `${Y}-10-01`, `${Y}-10-31`)).belumDiakrual).toEqual([]);
    await goTo(w, `${DEC}-05`);
    // November is booked; its reversal makes December negative until its own end.
    expect((await report(tx)).belumDiakrual).toEqual([{ month: NOV, notes: 0, vat: 0, unknown: 1 }, { month: DEC, notes: 1, vat: 396_000, unknown: 1 }]);
  }, { today: `${NOV}-25` }));

  it('an open month further back than the one before still names the notes whose PPN is not known', () => inWorld(async (tx, w) => {
    await pricedNote(tx, w, `${NOV}-21`, 1, null);
    await goTo(w, `${JAN}-05`);
    expect((await report(tx)).belumDiakrual).toEqual([NOV, DEC, JAN].map((month) => ({ month, notes: 0, vat: 0, unknown: 1 })));
    await tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate: new Date(`${NOV}-30T00:00:00Z`) }, update: { lockDate: new Date(`${NOV}-30T00:00:00Z`) } });
    expect((await report(tx)).belumDiakrual.map((p) => p.month)).toEqual([DEC, JAN]);
  }, { today: `${NOV}-25` }));

  it('refuses missing, wrong and reversed days, and details over more than one month', () => inWorld(async (tx) => {
    const viewer = await createCapUser(tx, [], { perms: { reports: 'view' } });
    const ask = async (path: string, query: Record<string, string>) => (await callRoute(taxRouter, 'get', path, { query, ...viewer })).status;
    expect(await ask('/report', { startDate: `${NOV}-01` })).toBe(400);
    expect(await ask('/report', { startDate: 'kemarin', endDate: `${NOV}-30` })).toBe(400);
    expect(await ask('/report', { startDate: `${DEC}-01`, endDate: `${NOV}-30` })).toBe(400);
    expect(await ask('/report/rows', { startDate: `${NOV}-01`, endDate: `${DEC}-01` })).toBe(400);
    const staff = await createCapUser(tx, [], { perms: { inventory: 'edit' } });
    expect((await callRoute(taxRouter, 'get', '/report/rows', { query: { startDate: `${NOV}-01`, endDate: `${NOV}-30` }, ...staff })).status).toBe(403);
  }));
});
