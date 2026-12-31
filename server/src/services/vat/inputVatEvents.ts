// Input PPN events: Purchase Invoices, their price revisions, returns, and assets bought with a journal of their own
// (the PPN of an asset on a Purchase Invoice is on its line).
import type { Prisma, VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { invoiceTaxSummary, type TaxedLine } from '../invoiceTaxSummary';
import { COUNTED_INVOICES } from './outputVatEvents';
import { dec, sumOf, vatEvent, type Db, type VatEvent, type VatEventRange } from './vatEvent';

const REVISION_SELECT = {
  vatCreditedDelta: true, lines: true, createdAt: true, journalEntry: { select: { date: true } },
} satisfies Prisma.PurchaseInvoiceRevisionSelect;
/** Revisions that moved credited PPN; none from before step 12 did. */
const MOVED_VAT = { status: 'Active' as const, vatCreditedDelta: { not: 0 } };
const LINE_SELECT = {
  id: true, quantity: true, rate: true, discount: true, amount: true, taxPct: true, pphPct: true, potonganItem: true,
} satisfies Prisma.PurchaseInvoiceItemSelect;

type StoredLine = Prisma.PurchaseInvoiceItemGetPayload<{ select: typeof LINE_SELECT }>;
type Revision = Prisma.PurchaseInvoiceRevisionGetPayload<{ select: typeof REVISION_SELECT }>;
type Terms = Omit<TaxedLine, 'quantity'>;
interface RevisedLine { itemId: string; revised: boolean; old: Terms; new: Terms }

/** How much a revision changed the tax base, from the old and new terms it stored per line. */
function baseChange(revision: Revision, items: readonly StoredLine[]): Decimal {
  const baseOf = (line: TaxedLine) => invoiceTaxSummary('purchase', { taxPct: 0, grandTotal: 0, items: [line] }).taxBase;
  const lines = revision.lines as unknown as RevisedLine[];
  return sumOf(lines.filter((l) => l.revised).flatMap((l) => {
    const quantity = items.find((i) => i.id === l.itemId)?.quantity;
    return quantity === undefined ? [] : [baseOf({ ...l.new, quantity }).minus(baseOf({ ...l.old, quantity }))];
  }));
}

/**
 * An Invoice counts what was credited when it was posted; each revision counts its change on its own day. The PPN
 * in the cost is that of the Invoice as it stands now, so together with the credited part it is all PPN of the
 * Invoice: before step 12, the one figure this report had.
 */
async function invoices(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.purchaseInvoice.findMany({
    where: { date, status: COUNTED_INVOICES },
    select: {
      id: true, invoiceNumber: true, date: true, grandTotal: true, taxPct: true, supplier: { select: { name: true } },
      items: { select: { ...LINE_SELECT, vatCredited: true } }, revisions: { where: MOVED_VAT, select: REVISION_SELECT },
    },
  });
  return rows.map((inv) => {
    const { ppn, taxBase } = invoiceTaxSummary('purchase', inv);
    const credited = sumOf(inv.items.map((l) => dec(l.vatCredited)));
    return vatEvent({
      side: 'input', kind: 'PURCHASE_INVOICE', date: inv.date, documentType: 'PurchaseInvoice', documentId: inv.id, number: inv.invoiceNumber, party: inv.supplier.name,
      base: taxBase.minus(sumOf(inv.revisions.map((r) => baseChange(r, inv.items)))),
      vat: credited.minus(sumOf(inv.revisions.map((r) => dec(r.vatCreditedDelta)))), inCost: ppn.minus(credited),
    });
  });
}

async function revisions(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.purchaseInvoiceRevision.findMany({
    where: { ...MOVED_VAT, purchaseInvoice: { status: COUNTED_INVOICES }, OR: [{ journalEntry: { date } }, { journalEntryId: null, createdAt: date }] },
    select: { ...REVISION_SELECT, purchaseInvoice: { select: { id: true, invoiceNumber: true, supplier: { select: { name: true } }, items: { select: LINE_SELECT } } } },
  });
  return rows.map((r) => vatEvent({
    side: 'input', kind: 'PURCHASE_REVISION', date: r.journalEntry?.date ?? r.createdAt, documentType: 'PurchaseInvoice', documentId: r.purchaseInvoice.id,
    number: r.purchaseInvoice.invoiceNumber, party: r.purchaseInvoice.supplier.name, base: baseChange(r, r.purchaseInvoice.items), vat: dec(r.vatCreditedDelta),
  }));
}

interface CreditedLine {
  vatCredited: { toString(): string };
  purchaseInvoiceItem: { taxPct: { toString(): string }; vatTreatment: VatTreatment | null; vatSharePct: { toString(): string } | null } | null;
}

/** The base behind the credited PPN of a returned line. */
function returnedBase({ vatCredited, purchaseInvoiceItem: line }: CreditedLine): Decimal {
  const pct = dec(line?.taxPct).times(line?.vatTreatment === 'SHARED' ? dec(line.vatSharePct).div(100) : 1);
  return pct.isZero() ? new Decimal(0) : dec(vatCredited).times(100).div(pct).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

async function returns(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.purchaseReturn.findMany({
    where: { date, status: 'Submitted', vatCredited: { not: 0 } },
    select: {
      id: true, returnNumber: true, date: true, vatCredited: true, supplier: { select: { name: true } }, purchaseInvoice: { select: { invoiceNumber: true } },
      items: { select: { vatCredited: true, purchaseInvoiceItem: { select: { taxPct: true, vatTreatment: true, vatSharePct: true } } } },
    },
  });
  return rows.map((r) => vatEvent({
    side: 'input', kind: 'PURCHASE_RETURN', date: r.date, documentType: 'PurchaseReturn', documentId: r.id, number: r.returnNumber, party: r.supplier.name,
    sourceNumber: r.purchaseInvoice?.invoiceNumber ?? null, base: sumOf(r.items.map(returnedBase)).negated(), vat: dec(r.vatCredited).negated(),
  }));
}

async function assets(db: Db, date: VatEventRange): Promise<VatEvent[]> {
  const rows = await db.fixedAsset.findMany({
    where: { acquisitionSource: 'NEW_JOURNAL', vatAmount: { gt: 0 }, acquisitionJournalEntry: { date, status: 'Submitted' } },
    select: { id: true, assetNumber: true, name: true, purchasePrice: true, vatAmount: true, vatCredited: true, acquisitionJournalEntry: { select: { date: true } } },
  });
  return rows.map((a) => vatEvent({
    side: 'input', kind: 'ASSET', date: a.acquisitionJournalEntry!.date, documentType: 'FixedAsset', documentId: a.id, number: a.assetNumber, party: a.name,
    base: a.purchasePrice === null ? null : dec(a.purchasePrice), vat: dec(a.vatCredited), inCost: dec(a.vatAmount).minus(dec(a.vatCredited)),
  }));
}

export async function inputVatEvents(db: Db, range: VatEventRange): Promise<VatEvent[]> {
  return [...(await invoices(db, range)), ...(await revisions(db, range)), ...(await returns(db, range)), ...(await assets(db, range))];
}
