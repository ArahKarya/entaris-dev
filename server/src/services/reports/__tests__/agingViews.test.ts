import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { ageFrom, assembleAging, type AgingDocument, type AgingInput } from '../agingAsOf';
import {
  agingReportView, agingSideOf, agingWidgetView, openDocumentsNow, overdueView, parseScheduleQuery, partyBookAging, scheduleView, upcomingDueView,
  type OpenDocument,
} from '../agingViews';

const D = (n: number) => new Prisma.Decimal(n);
const AS_OF = '2411-12-31';

/** A document aged from its due day, else its own day (the one age rule). */
const doc = (id: string, partyId: string, outstanding: number, day: string, dueDay: string | null = null): AgingDocument => ({
  id, number: `INV-${id}`, partyId, partyName: `Nama ${partyId}`, day, dueDay, age: ageFrom(AS_OF, dueDay ?? day),
  grandTotal: D(outstanding), payments: D(0), deposits: D(0), returns: D(0), adjustments: D(0),
  outstanding: D(outstanding), storedOutstanding: D(outstanding),
});

const report = (over: Partial<AgingInput> = {}) => assembleAging({
  side: 'RECEIVABLE', asOf: AS_OF, documents: [], openings: [], adjustments: new Map(), gl: new Map(), names: new Map(), ...over,
});

const open = (side: OpenDocument['side'], d: AgingDocument): OpenDocument => ({ ...d, side });

describe('aging report view', () => {
  const r = report({
    documents: [doc('a', 'p1', 1000, '2411-11-01'), doc('b', 'p1', 500, '2411-12-20', '2412-01-31')],
    openings: [{ partyId: 'p2', partyName: 'Nama p2', amount: D(300), day: '2411-01-01' }],
    adjustments: new Map([['p1', D(50)]]),
    gl: new Map<string | null, Prisma.Decimal>([['p1', D(1600)], ['p2', D(300)], [null, D(70)]]),
    names: new Map(),
  });

  it('is per party id with buckets, opening, adjustment, difference and a total equal to the GL', () => {
    const v = agingReportView(r, null);
    expect(v).toMatchObject({ type: 'Customer', asOf: AS_OF, glTotal: 1970, total: 1970, opening: 300, adjustments: 50, difference: 120 });
    expect(v.parties).toEqual([
      { partyId: 'p1', name: 'Nama p1', current: 500, d1to30: 0, d31to60: 1000, d61to90: 0, over90: 0, opening: 0, adjustments: 50, difference: 50, total: 1600 },
      { partyId: 'p2', name: 'Nama p2', current: 0, d1to30: 0, d31to60: 0, d61to90: 0, over90: 300, opening: 300, adjustments: 0, difference: 0, total: 300 },
      { partyId: null, name: 'Tanpa pihak', current: 0, d1to30: 0, d31to60: 0, d61to90: 0, over90: 0, opening: 0, adjustments: 0, difference: 70, total: 70 },
    ]);
    expect(v.buckets).toEqual({ current: 500, d1to30: 0, d31to60: 1000, d61to90: 0, over90: 300 });
  });

  it('keeps the old array under legacy: aged amounts only, rows without one left out', () => {
    expect(agingReportView(r, 'en').legacy).toEqual([
      { name: 'Nama p1', current: 500, 1: 0, 31: 1000, 61: 0, 91: 0, total: 1500 },
      { name: 'Nama p2', current: 0, 1: 0, 31: 0, 61: 0, 91: 300, total: 300 },
    ]);
    expect(agingReportView(r, 'en').parties[2].name).toBe('No party');
  });

  it('reads the side from type: Supplier is the payable side, anything else the receivable side', () => {
    expect([agingSideOf('Supplier'), agingSideOf('Customer'), agingSideOf(undefined), agingSideOf('x')]).toEqual(['PAYABLE', 'RECEIVABLE', 'RECEIVABLE', 'RECEIVABLE']);
  });
});

describe('aging widget view', () => {
  const ar = report({ documents: [doc('a', 'p1', 1000, '2411-10-15')], gl: new Map<string | null, Prisma.Decimal>([['p1', D(1000)]]) });
  const ap = report({ side: 'PAYABLE', documents: [doc('b', 's1', 400, '2411-12-30')], gl: new Map<string | null, Prisma.Decimal>([['s1', D(450)]]) });

  it('ages an invoice without a due date from its date; a sixth bucket holds what has no age; totals = GL', () => {
    const v = agingWidgetView(ar, ap, null);
    expect(v.receivable.map((b) => [b.label, b.amount])).toEqual([
      ['Belum JT', 0], ['1-30 hari', 0], ['31-60 hari', 0], ['61-90 hari', 1000], ['>90 hari', 0], ['Penyesuaian & selisih buku besar', 0],
    ]);
    expect(v.payable.map((b) => b.amount)).toEqual([0, 400, 0, 0, 0, 50]);
    expect([v.totalReceivable, v.totalPayable, v.asOf]).toEqual([1000, 450, AS_OF]);
    expect(agingWidgetView(ar, ap, 'en').payable[5].label).toBe('Adjustments & ledger difference');
  });

  it('has five buckets when nothing is unaged', () => {
    expect(agingWidgetView(ar, ar, null).receivable).toHaveLength(5);
  });

  it('carries the GL difference per side apart from the sixth bucket, so an adjustment alone is no difference', () => {
    expect([agingWidgetView(ar, ap, null).differenceReceivable, agingWidgetView(ar, ap, null).differencePayable]).toEqual([0, 50]);
    const adjusted = report({
      documents: [doc('a', 'p1', 1000, '2411-10-15')],
      adjustments: new Map([['p1', D(200)]]),
      gl: new Map<string | null, Prisma.Decimal>([['p1', D(1200)]]),
    });
    const v = agingWidgetView(adjusted, ar, null);
    expect(v.receivable[5].amount).toBe(200);
    expect([v.differenceReceivable, v.differencePayable, v.partiesWithDifferenceReceivable, v.partiesWithDifferencePayable]).toEqual([0, 0, 0, 0]);
    expect(agingWidgetView(ar, ap, null).partiesWithDifferencePayable).toBe(1);
  });

  it('keeps the sixth bucket and counts the parties when party differences offset to 0', () => {
    // p1's invoice is open but its AR was cleared without a party: -1000 on p1, +1000 without a party.
    const offset = report({
      documents: [doc('a', 'p1', 1000, '2411-10-15')],
      gl: new Map<string | null, Prisma.Decimal>([['p1', D(0)], [null, D(1000)]]),
    });
    const v = agingWidgetView(offset, ar, null);
    expect(v.receivable).toHaveLength(6);
    expect(v.receivable[5].amount).toBe(0);
    expect([v.differenceReceivable, v.partiesWithDifferenceReceivable, v.totalReceivable]).toEqual([0, 2, 1000]);
  });
});

describe('due lists, schedules and the party book', () => {
  const receivable = [doc('late', 'p1', 100, '2411-10-01'), doc('today', 'p1', 300, '2411-12-01', AS_OF), doc('soon', 'p2', 400, '2411-12-01', '2412-01-05')];
  const docs = [
    open('RECEIVABLE', receivable[0]),
    open('PAYABLE', doc('nodue', 's1', 200, '2411-12-30')),
    open('RECEIVABLE', receivable[1]),
    open('RECEIVABLE', receivable[2]),
    open('PAYABLE', doc('far', 's1', 500, '2411-12-01', '2412-02-28')),
  ];

  it('overdue: past the due day, else the invoice day, most days first', () => {
    expect(overdueView(docs, 10).map((x) => [x.type, x.invoiceNumber, x.daysOverdue, x.dueDate])).toEqual([
      ['sales', 'INV-late', 91, '2411-10-01'], ['purchase', 'INV-nodue', 1, '2411-12-30'],
    ]);
    expect(overdueView(docs, 1)).toHaveLength(1);
  });

  it('upcoming: due today up to the horizon, nearest first', () => {
    expect(upcomingDueView(docs, 14, 8).map((x) => [x.invoiceNumber, x.daysLeft])).toEqual([['INV-today', 0], ['INV-soon', 5]]);
  });

  it('schedule: days until the age day, status from it, totals in Decimal', () => {
    const v = scheduleView(docs.filter((x) => x.side === 'PAYABLE'), 'PAYABLE');
    expect(v.invoices.map((i) => [i.invoiceNumber, i.supplierId, i.dueDate, i.daysUntilDue, i.status])).toEqual([
      ['INV-nodue', 's1', null, -1, 'overdue'], ['INV-far', 's1', '2412-02-28', 59, 'on_track'],
    ]);
    expect(v.summary).toEqual({ totalOutstanding: 700, overdueAmount: 200, dueSoonAmount: 0, totalInvoices: 2 });
    const r = scheduleView(docs.filter((x) => x.side === 'RECEIVABLE'), 'RECEIVABLE');
    expect(r.invoices.map((i) => [i.invoiceNumber, i.customerName, i.status])).toEqual([
      ['INV-late', 'Nama p1', 'overdue'], ['INV-today', 'Nama p1', 'due_soon'], ['INV-soon', 'Nama p2', 'due_soon'],
    ]);
  });

  it('schedules: searched, filtered, sorted and paged; the summary covers every match, not the page', () => {
    const view = (query: Record<string, string>) => {
      const parsed = parseScheduleQuery(query);
      if (!parsed.ok) throw new Error(parsed.error);
      return scheduleView(docs.filter((x) => x.side === 'RECEIVABLE'), 'RECEIVABLE', parsed.query);
    };
    const numbers = (query: Record<string, string>) => view(query).invoices.map((i) => i.invoiceNumber);
    expect(numbers({ search: 'nama P1' })).toEqual(['INV-late', 'INV-today']);
    expect(numbers({ search: 'inv-soon' })).toEqual(['INV-soon']);
    expect(numbers({ partyId: 'p2' })).toEqual(['INV-soon']);
    expect(numbers({ status: 'overdue' })).toEqual(['INV-late']);
    expect(numbers({ startDate: AS_OF, endDate: AS_OF })).toEqual(['INV-today']);
    expect(numbers({ sort: '-dueDate' })).toEqual(['INV-soon', 'INV-today', 'INV-late']);
    const page = view({ page: '2', limit: '1' });
    expect(page).toMatchObject({ total: 3, page: 2, limit: 1, summary: view({}).summary });
    expect(page.invoices.map((i) => i.invoiceNumber)).toEqual(['INV-today']);
    // Without page and limit the body is what it always was.
    expect(Object.keys(view({}))).toEqual(['invoices', 'summary']);
    expect(parseScheduleQuery({ status: 'x' })).toMatchObject({ ok: false });
    expect(parseScheduleQuery({ endDate: '31/12/2026' })).toMatchObject({ ok: false });
  });

  it('party book: old bucket keys plus what has no age and the GL total; the longest overdue invoices', () => {
    const r = report({
      documents: receivable,
      gl: new Map<string | null, Prisma.Decimal>([['p1', D(450)], ['p2', D(400)]]),
    });
    const v = partyBookAging(r);
    expect(v.buckets).toEqual({ current: 700, d30: 0, d60: 0, d90: 0, over90: 100, adjustments: 0, difference: 50, total: 850 });
    expect(v.invoices).toEqual([{ id: 'late', invoiceNumber: 'INV-late', customerName: 'Nama p1', outstanding: 100, daysOverdue: 91, dueDate: '2411-10-01' }]);
  });
});

describe('open-now documents (overdue, upcoming-due, schedules)', () => {
  const at = (day: string) => new Date(`${day}T00:00:00+07:00`);
  const row = (id: string, date: string, dueDate: string | null, outstanding: number) => ({
    id, invoiceNumber: `INV-${id}`, partyId: `p-${id}`, date: at(date), dueDate: dueDate ? at(dueDate) : null,
    grandTotal: D(outstanding), outstanding: D(outstanding),
  });
  const db = {
    // A sales invoice due 1 Dec still open; a purchase invoice dated after today.
    salesInvoice: { findMany: vi.fn().mockResolvedValue([{ ...row('si', '2026-11-01', '2026-12-01', 10), customer: { name: 'C' } }]) },
    purchaseInvoice: { findMany: vi.fn().mockResolvedValue([{ ...row('pi', '2026-12-28', '2027-01-27', 50), supplier: { name: 'S' } }]) },
  };

  it('reads the stored outstanding with no date cut-off, so a future-dated invoice is listed, aged on today', async () => {
    const docs = await openDocumentsNow(db as unknown as Prisma.TransactionClient, '2026-12-22');
    const where = { outstanding: { gt: 0 }, status: { notIn: ['Draft', 'Cancelled'] } };
    expect(db.salesInvoice.findMany.mock.calls[0][0].where).toEqual(where);
    expect(db.purchaseInvoice.findMany.mock.calls[0][0].where).toEqual(where);
    expect(docs.map((x) => [x.side, x.number, x.partyName, x.day, x.dueDay, x.age.days, x.outstanding.toNumber()])).toEqual([
      ['RECEIVABLE', 'INV-si', 'C', '2026-11-01', '2026-12-01', 21, 10],
      ['PAYABLE', 'INV-pi', 'S', '2026-12-28', '2027-01-27', -36, 50],
    ]);
    const payable = scheduleView(docs.filter((x) => x.side === 'PAYABLE'), 'PAYABLE');
    expect(payable.invoices.map((i) => [i.invoiceNumber, i.daysUntilDue, i.status])).toEqual([['INV-pi', 36, 'on_track']]);
    expect(payable.summary.totalOutstanding).toBe(50);
  });
});
