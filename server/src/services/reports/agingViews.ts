// What the routes serve from the one aging reconstruction (agingAsOf.ts, PR-9.A3, E2-R18): the aging
// report, the dashboard aging widget and the party book; and the open-now lists (overdue, upcoming-due,
// the due-date schedules) from the stored outstanding. Every age here is the one age rule (documentAge:
// calendar days between WIB business dates, from dueDate, or from the document date without one).
// Money stays Decimal until these views turn it into JSON numbers.
import { Prisma, type PrismaClient } from '@prisma/client';
import { translateMessage } from '../../i18n/translateMessage';
import { DEFAULT_LANGUAGE, type Language } from '../../utils/language';
import { businessDayOf } from '../../utils/businessDate';
import {
  AGING_BUCKETS, documentAge, type AgingBuckets, type AgingDocument, type AgingReport, type AgingSide,
} from './agingAsOf';
import type { Day } from '../ledger/ledgerQueries';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

const ZERO = new Prisma.Decimal(0);

/** Label of the row for ledger lines on the side's accounts without a party. */
export const NO_PARTY_LABEL = 'Tanpa pihak';
/** Widget bucket for what has no age: manual adjustments and the difference against the GL. */
export const UNAGED_LABEL = 'Penyesuaian & selisih GL';

/** `type=Supplier` is the payable side; anything else the receivable side (the route's old default). */
export const agingSideOf = (type: unknown): AgingSide => (type === 'Supplier' ? 'PAYABLE' : 'RECEIVABLE');

/**
 * Runs `fn` on one REPEATABLE READ snapshot, so the documents, the openings and the GL a report ties
 * together are read at the same instant (a payment posted in between cannot show as a difference).
 * `maxWait` (ms) is how long it may wait for a pool connection (Prisma's default 2 s otherwise).
 */
export function inAgingSnapshot<T>(db: PrismaClient, fn: (tx: Tx) => Promise<T>, opts: { maxWait?: number } = {}): Promise<T> {
  return db.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000, ...opts });
}

type BucketNumbers = Record<(typeof AGING_BUCKETS)[number], number>;

const bucketNumbers = (b: AgingBuckets): BucketNumbers =>
  Object.fromEntries(AGING_BUCKETS.map((k) => [k, b[k].toNumber()])) as BucketNumbers;

const bucketSum = (b: AgingBuckets): Decimal => AGING_BUCKETS.reduce((s, k) => s.add(b[k]), ZERO);

export interface AgingReportRow extends BucketNumbers {
  partyId: string | null;
  name: string;
  /** Opening part of the buckets. */
  opening: number;
  adjustments: number;
  difference: number;
  /** Buckets + adjustments + difference = the party's GL balance. */
  total: number;
}

/** The pre-PR-9.A3 shape (per party now, not per name): aged amounts only, total = their sum. */
export interface LegacyAgingRow {
  name: string;
  current: number;
  1: number;
  31: number;
  61: number;
  91: number;
  total: number;
}

/**
 * GET /reports/aging body: one row per party id, the totals, and the old array under `legacy` for one
 * wave (its removal is deferred with PR-9.E3). `glTotal` = the GL of the side's accounts = `total`.
 */
export function agingReportView(report: AgingReport, lang: Language | null) {
  const name = (n: string | null) => n ?? translateMessage(NO_PARTY_LABEL, lang ?? DEFAULT_LANGUAGE);
  const parties: AgingReportRow[] = report.parties.map((p) => ({
    partyId: p.partyId,
    name: name(p.name),
    ...bucketNumbers(p.buckets),
    opening: p.opening.toNumber(),
    adjustments: p.adjustments.toNumber(),
    difference: p.difference.toNumber(),
    total: p.total.toNumber(),
  }));
  const legacy: LegacyAgingRow[] = report.parties
    .filter((p) => AGING_BUCKETS.some((k) => !p.buckets[k].isZero()))
    .map((p) => ({
      name: name(p.name),
      current: p.buckets.current.toNumber(),
      1: p.buckets.d1to30.toNumber(),
      31: p.buckets.d31to60.toNumber(),
      61: p.buckets.d61to90.toNumber(),
      91: p.buckets.over90.toNumber(),
      total: bucketSum(p.buckets).toNumber(),
    }));
  const t = report.totals;
  return {
    type: report.side === 'PAYABLE' ? 'Supplier' : 'Customer',
    asOf: report.asOf,
    parties,
    buckets: bucketNumbers(t.buckets),
    documents: t.documents.toNumber(),
    opening: t.opening.toNumber(),
    adjustments: t.adjustments.toNumber(),
    difference: t.difference.toNumber(),
    glTotal: t.gl.toNumber(),
    total: bucketSum(t.buckets).add(t.adjustments).add(t.difference).toNumber(),
    legacy,
  };
}

const WIDGET_LABELS: Readonly<Record<(typeof AGING_BUCKETS)[number], string>> = {
  current: 'Belum JT', d1to30: '1-30 hari', d31to60: '31-60 hari', d61to90: '61-90 hari', over90: '>90 hari',
};

const partiesWithDifference = (r: AgingReport): number => r.parties.filter((p) => !p.difference.isZero()).length;

/**
 * GET /dashboard/aging-summary body: five age buckets per side, plus a sixth for adjustments and the
 * GL difference when either side has one (or a party has a difference that others offset), so the
 * buckets add up to the totals, which are the GL. differenceReceivable / differencePayable and
 * partiesWithDifference* carry the GL difference alone, for the needs-review flag.
 */
export function agingWidgetView(ar: AgingReport, ap: AgingReport, lang: Language | null) {
  const unaged = (r: AgingReport) => r.totals.adjustments.add(r.totals.difference);
  const withUnaged = [ar, ap].some((r) => !unaged(r).isZero() || partiesWithDifference(r) > 0);
  const buckets = (r: AgingReport) => [
    ...AGING_BUCKETS.map((k) => ({ label: WIDGET_LABELS[k], amount: r.totals.buckets[k].toNumber() })),
    ...(withUnaged ? [{ label: UNAGED_LABEL, amount: unaged(r).toNumber() }] : []),
  ].map((b) => ({ ...b, label: translateMessage(b.label, lang ?? DEFAULT_LANGUAGE) }));
  return {
    asOf: ar.asOf,
    receivable: buckets(ar),
    payable: buckets(ap),
    totalReceivable: ar.totals.gl.toNumber(),
    totalPayable: ap.totals.gl.toNumber(),
    // The GL difference alone (manual adjustments are booked, not a gap): the net per side, and how many
    // parties have one, since party differences of opposite sign can net to 0.
    differenceReceivable: ar.totals.difference.toNumber(),
    differencePayable: ap.totals.difference.toNumber(),
    partiesWithDifferenceReceivable: partiesWithDifference(ar),
    partiesWithDifferencePayable: partiesWithDifference(ap),
  };
}

/** An open invoice as the operational lists show it: what is left on it now and its age today. */
export type OpenDocument = Pick<AgingDocument, 'id' | 'number' | 'partyId' | 'partyName' | 'day' | 'dueDay' | 'age' | 'grandTotal' | 'outstanding'> & {
  side: AgingSide;
};

const OPEN_NOW = { outstanding: { gt: 0 }, status: { notIn: ['Draft', 'Cancelled'] as Array<'Draft' | 'Cancelled'> } };

/**
 * Sales and purchase invoices open now (stored outstanding above 0, not Draft or Cancelled), whatever
 * their date, each aged on `today` by the one age rule. The overdue / upcoming-due lists and the
 * schedules are what is open now, not a past position: an invoice dated after today is listed, and a
 * payment dated after today has already settled what it settled. The aging as of a date (report,
 * widget, party book) leaves both out until their day, as the GL does.
 */
export async function openDocumentsNow(db: Tx, today: Day, sides: readonly AgingSide[] = ['RECEIVABLE', 'PAYABLE']): Promise<OpenDocument[]> {
  const select = { id: true, invoiceNumber: true, partyId: true, date: true, dueDate: true, grandTotal: true, outstanding: true } as const;
  const out: OpenDocument[] = [];
  for (const side of sides) {
    const rows = side === 'RECEIVABLE'
      ? (await db.salesInvoice.findMany({ where: OPEN_NOW, select: { ...select, customer: { select: { name: true } } } }))
        .map(({ customer, ...r }) => ({ ...r, partyName: customer.name }))
      : (await db.purchaseInvoice.findMany({ where: OPEN_NOW, select: { ...select, supplier: { select: { name: true } } } }))
        .map(({ supplier, ...r }) => ({ ...r, partyName: supplier.name }));
    out.push(...rows.map((r) => ({
      side, id: r.id, number: r.invoiceNumber, partyId: r.partyId, partyName: r.partyName,
      day: businessDayOf(r.date), dueDay: r.dueDate ? businessDayOf(r.dueDate) : null, age: documentAge(today, r),
      grandTotal: r.grandTotal, outstanding: r.outstanding,
    })));
  }
  return out;
}

/** Days left to the age day (0 on it, negative past it); never -0. */
const daysLeft = (d: Pick<AgingDocument, 'age'>): number => 0 - d.age.days || 0;

const docType = (d: OpenDocument) => (d.side === 'RECEIVABLE' ? 'sales' as const : 'purchase' as const);

/** GET /dashboard/overdue: past the age day (due day, else invoice day), most days first. */
export function overdueView(docs: readonly OpenDocument[], limit: number) {
  return docs
    .filter((d) => d.age.days > 0)
    .sort((a, b) => b.age.days - a.age.days || a.number.localeCompare(b.number))
    .slice(0, limit)
    .map((d) => ({
      type: docType(d), invoiceNumber: d.number, partyName: d.partyName, amount: d.outstanding.toNumber(),
      dueDate: d.age.from, daysOverdue: d.age.days,
    }));
}

/** GET /dashboard/upcoming-due: due today up to `horizon` days ahead, nearest first. */
export function upcomingDueView(docs: readonly OpenDocument[], horizon: number, limit: number) {
  return docs
    .filter((d) => d.age.days <= 0 && daysLeft(d) <= horizon)
    .sort((a, b) => b.age.days - a.age.days || a.number.localeCompare(b.number))
    .slice(0, limit)
    .map((d) => ({
      type: docType(d), invoiceNumber: d.number, partyName: d.partyName, amount: d.outstanding.toNumber(),
      dueDate: d.age.from, daysLeft: daysLeft(d),
    }));
}

/** Schedule status from the days left to the age day: overdue, due within 7 days, or on track. */
const scheduleStatus = (daysUntilDue: number) => (daysUntilDue < 0 ? 'overdue' : daysUntilDue <= 7 ? 'due_soon' : 'on_track');

/**
 * GET /reports/receivable-schedule and /payable-schedule body. `daysUntilDue` counts to the due day,
 * else to the invoice day, so an invoice without a due date is overdue from the day after its date.
 */
export function scheduleView(docs: readonly OpenDocument[], side: AgingSide) {
  const party = side === 'RECEIVABLE' ? 'customer' : 'supplier';
  const invoices = [...docs]
    .sort((a, b) => a.age.from.localeCompare(b.age.from) || a.number.localeCompare(b.number))
    .map((d) => ({
      id: d.id,
      invoiceNumber: d.number,
      [`${party}Name`]: d.partyName,
      [`${party}Id`]: d.partyId,
      date: d.day,
      dueDate: d.dueDay,
      grandTotal: d.grandTotal.toNumber(),
      outstanding: d.outstanding.toNumber(),
      daysUntilDue: daysLeft(d),
      status: scheduleStatus(daysLeft(d)),
    }));
  const sum = (pick: (d: OpenDocument) => boolean) => docs.filter(pick).reduce((s, d) => s.add(d.outstanding), ZERO).toNumber();
  return {
    invoices,
    summary: {
      totalOutstanding: sum(() => true),
      overdueAmount: sum((d) => scheduleStatus(daysLeft(d)) === 'overdue'),
      dueSoonAmount: sum((d) => scheduleStatus(daysLeft(d)) === 'due_soon'),
      totalInvoices: invoices.length,
    },
  };
}

/**
 * The party book's aging block (GET /parties/dashboard): the five buckets under their old keys, what
 * has no age, the GL total, and the ten invoices longest past their age day.
 */
export function partyBookAging(report: AgingReport) {
  const b = report.totals.buckets;
  const party = report.side === 'RECEIVABLE' ? 'customerName' : 'supplierName';
  const invoices = report.parties
    .flatMap((p) => p.documents)
    .filter((d) => d.age.days > 0 && d.outstanding.gt(0))
    .sort((x, y) => y.age.days - x.age.days || x.number.localeCompare(y.number))
    .slice(0, 10)
    .map((d) => ({ id: d.id, invoiceNumber: d.number, [party]: d.partyName, outstanding: d.outstanding.toNumber(), daysOverdue: d.age.days, dueDate: d.age.from }));
  return {
    buckets: {
      current: b.current.toNumber(), d30: b.d1to30.toNumber(), d60: b.d31to60.toNumber(), d90: b.d61to90.toNumber(), over90: b.over90.toNumber(),
      adjustments: report.totals.adjustments.toNumber(), difference: report.totals.difference.toNumber(), total: report.totals.gl.toNumber(),
    },
    invoices,
  };
}
