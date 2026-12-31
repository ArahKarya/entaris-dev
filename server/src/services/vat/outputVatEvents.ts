// Output PPN events: Invoices, deliveries without an Invoice at a month end and their reversal, goods given away,
// rests closed as not charged, and returns.
import type { VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { invoiceTaxSummary } from '../invoiceTaxSummary';
import { dec, sumOf, vatEvent, type Db, type VatEvent, type VatEventRange } from './vatEvent';

export const COUNTED_INVOICES = { in: ['Submitted' as const, 'Paid' as const, 'PartiallyPaid' as const, 'Overdue' as const] };

const ACTIVE_JOURNAL = { status: 'Submitted' as const };

interface UntaxedLine {
  vatStatus: VatStatus | null;
  taxed: boolean;
  amount: Decimal;
}

/** The tax return lists sales without PPN apart, by why they have none. */
function untaxed(lines: readonly UntaxedLine[], sign: 1 | -1 = 1): Pick<VatEvent, 'exempt' | 'notTaxable'> {
  const of = (status: VatStatus) => sumOf(lines.filter((l) => !l.taxed && l.vatStatus === status).map((l) => l.amount)).times(sign);
  return { exempt: of('EXEMPT'), notTaxable: of('NOT_TAXABLE') };
}

async function invoices(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.salesInvoice.findMany({
    where: { date, status: COUNTED_INVOICES },
    select: {
      id: true, invoiceNumber: true, date: true, grandTotal: true, taxPct: true, customer: { select: { name: true } },
      items: { select: { quantity: true, rate: true, discount: true, amount: true, taxPct: true, pphPct: true, vatStatus: true } },
    },
  });
  return rows.map((inv) => {
    const { ppn, taxBase } = invoiceTaxSummary('sales', inv);
    // The journal has no PPN line unless the total is above 0 (salesInvoiceSubmit.ts).
    const posted = ppn.gt(0);
    return vatEvent({
      side: 'output', kind: 'INVOICE', date: inv.date, documentType: 'SalesInvoice', documentId: inv.id, number: inv.invoiceNumber, party: inv.customer.name,
      base: posted ? taxBase : new Decimal(0), vat: posted ? ppn : new Decimal(0),
      ...untaxed(inv.items.map((l) => ({ vatStatus: l.vatStatus, taxed: dec(l.taxPct).gt(0), amount: dec(l.amount) }))),
    });
  });
}

/** Both journals of a pair; each counts in the month of its own day, also a pair that corrects a locked month. */
async function accruals(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.deliveryAccrual.findMany({
    where: { status: 'Active', OR: [{ accrualJournal: { date } }, { reversalJournal: { date } }] },
    select: {
      vat: true, party: { select: { name: true } }, deliveryOrder: { select: { id: true, doNumber: true } },
      accrualJournal: { select: { date: true } }, reversalJournal: { select: { date: true } },
      lines: { select: { vatBase: true, vatPct: true, vatStatus: true } },
    },
  });
  const within = (day: Date) => day >= date.gte && day < date.lt;
  return rows.flatMap((pair) => {
    const lines = pair.lines.map((l) => ({ vatStatus: l.vatStatus, taxed: dec(l.vatPct).gt(0), amount: dec(l.vatBase) }));
    const base = sumOf(lines.filter((l) => l.taxed).map((l) => l.amount));
    const at = (kind: 'DELIVERY_ACCRUAL' | 'DELIVERY_ACCRUAL_BACK', day: Date, sign: 1 | -1) => (within(day) ? [vatEvent({
      side: 'output', kind, date: day, documentType: 'DeliveryOrder', documentId: pair.deliveryOrder.id, number: pair.deliveryOrder.doNumber, party: pair.party.name,
      base: base.times(sign), vat: dec(pair.vat).times(sign), ...untaxed(lines, sign),
    })] : []);
    return [...at('DELIVERY_ACCRUAL', pair.accrualJournal.date, 1), ...at('DELIVERY_ACCRUAL_BACK', pair.reversalJournal.date, -1)];
  });
}

/** Samples, donations and replacements: PPN on the cost, in the cost journal of the note. */
async function freeGoods(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.deliveryOrder.findMany({
    where: {
      status: 'Submitted', noteType: { not: 'SALES' }, items: { some: { vatAmount: { gt: 0 } } },
      OR: [{ cogsJournal: { date } }, { cogsJournalId: null, date }],
    },
    select: {
      id: true, doNumber: true, date: true, customer: { select: { name: true } }, cogsJournal: { select: { date: true } },
      items: { select: { vatBase: true, vatAmount: true } },
    },
  });
  return rows.map((note) => vatEvent({
    side: 'output', kind: 'FREE_GOODS', date: note.cogsJournal?.date ?? note.date, documentType: 'DeliveryOrder', documentId: note.id, number: note.doNumber,
    party: note.customer.name, base: sumOf(note.items.filter((l) => dec(l.vatAmount).gt(0)).map((l) => dec(l.vatBase))), vat: sumOf(note.items.map((l) => dec(l.vatAmount))),
  }));
}

/** PPN that stays due on goods received and not charged. The closing stores no amount of its own: only its journal has it. */
async function closedRests(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const journal = { select: { date: true, items: { select: { credit: true } } } };
  const note = { select: { id: true, doNumber: true, customer: { select: { name: true } } } };
  const [closed, reopened] = [
    await db.deliveryRestClosure.findMany({ where: { vatJournal: { date, ...ACTIVE_JOURNAL } }, select: { deliveryOrder: note, vatJournal: journal } }),
    await db.deliveryRestClosure.findMany({ where: { reopenVatJournal: { date, ...ACTIVE_JOURNAL } }, select: { deliveryOrder: note, reopenVatJournal: journal } }),
  ];
  type Posted = NonNullable<(typeof closed)[number]['vatJournal']>;
  const event = (kind: 'REST_NOT_CHARGED' | 'REST_REOPENED', { deliveryOrder: sj }: (typeof closed)[number] | (typeof reopened)[number], posted: Posted, sign: 1 | -1) => vatEvent({
    side: 'output', kind, date: posted.date, documentType: 'DeliveryOrder', documentId: sj.id, number: sj.doNumber, party: sj.customer.name,
    vat: sumOf(posted.items.map((l) => dec(l.credit))).times(sign),
  });
  return [
    ...closed.map((c) => event('REST_NOT_CHARGED', c, c.vatJournal!, 1)),
    ...reopened.map((c) => event('REST_REOPENED', c, c.reopenVatJournal!, -1)),
  ];
}

/** Returns of an Invoice, and of goods given away; a return of a sale before its Invoice changes the accrual instead. */
async function returns(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.salesReturn.findMany({
    where: { date, status: 'Submitted' },
    select: {
      id: true, returnNumber: true, date: true, subtotal: true, taxAmount: true, buyerNoteNumber: true, customer: { select: { name: true } },
      salesInvoice: { select: { invoiceNumber: true } }, deliveryOrder: { select: { doNumber: true } },
      items: {
        select: { amount: true, taxAmount: true, salesInvoiceItem: { select: { vatStatus: true } }, deliveryOrderItem: { select: { vatPct: true } } },
      },
    },
  });
  return rows.map((r) => {
    const lines = r.items.map((l) => ({ vatStatus: l.salesInvoiceItem?.vatStatus ?? null, taxed: !dec(l.taxAmount).isZero(), amount: dec(l.amount) }));
    // A return of goods given away stores the PPN only; its base is the cost it was worked out from.
    const costBase = r.items.flatMap(({ taxAmount, deliveryOrderItem }) => {
      const pct = dec(deliveryOrderItem?.vatPct);
      return pct.gt(0) ? [dec(taxAmount).times(100).div(pct).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)] : [];
    });
    const taxed = lines.filter((l) => l.taxed);
    // Old returns have their PPN on the header only.
    const billedBase = taxed.length === 0 && !dec(r.taxAmount).isZero() ? dec(r.subtotal) : sumOf(taxed.map((l) => l.amount));
    const base = r.salesInvoice ? billedBase : sumOf(costBase);
    return vatEvent({
      side: 'output', kind: 'SALES_RETURN', date: r.date, documentType: 'SalesReturn', documentId: r.id, number: r.returnNumber, party: r.customer.name,
      sourceNumber: r.salesInvoice?.invoiceNumber ?? r.deliveryOrder?.doNumber ?? null, buyerNoteNumber: r.buyerNoteNumber,
      base: base.negated(), vat: dec(r.taxAmount).negated(), ...untaxed(lines, -1),
    });
  });
}

export async function outputVatEvents(db: Db, range: VatEventRange): Promise<VatEvent[]> {
  return [
    ...(await invoices(db, range)), ...(await accruals(db, range)), ...(await freeGoods(db, range)), ...(await closedRests(db, range)), ...(await returns(db, range)),
  ];
}
