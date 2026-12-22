import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { ageFrom, assembleAging, type AgingDocument, type AgingInput } from '../agingAsOf';
import {
  agingReportView, agingSideOf, agingWidgetView, overdueView, partyBookAging, scheduleView, upcomingDueView, type OpenDocument,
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
      ['Belum JT', 0], ['1-30 hari', 0], ['31-60 hari', 0], ['61-90 hari', 1000], ['>90 hari', 0], ['Penyesuaian & selisih GL', 0],
    ]);
    expect(v.payable.map((b) => b.amount)).toEqual([0, 400, 0, 0, 0, 50]);
    expect([v.totalReceivable, v.totalPayable, v.asOf]).toEqual([1000, 450, AS_OF]);
    expect(agingWidgetView(ar, ap, 'en').payable[5].label).toBe('Adjustments & GL difference');
  });

  it('has five buckets when nothing is unaged', () => {
    expect(agingWidgetView(ar, ar, null).receivable).toHaveLength(5);
  });
});

describe('due lists, schedules and the party book', () => {
  const docs = [
    open('RECEIVABLE', doc('late', 'p1', 100, '2411-10-01')),
    open('PAYABLE', doc('nodue', 's1', 200, '2411-12-30')),
    open('RECEIVABLE', doc('today', 'p1', 300, '2411-12-01', AS_OF)),
    open('RECEIVABLE', doc('soon', 'p2', 400, '2411-12-01', '2412-01-05')),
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

  it('party book: old bucket keys plus what has no age and the GL total; the longest overdue invoices', () => {
    const r = report({
      documents: docs.filter((x) => x.side === 'RECEIVABLE'),
      gl: new Map<string | null, Prisma.Decimal>([['p1', D(450)], ['p2', D(400)]]),
    });
    const v = partyBookAging(r);
    expect(v.buckets).toEqual({ current: 700, d30: 0, d60: 0, d90: 0, over90: 100, adjustments: 0, difference: 50, total: 850 });
    expect(v.invoices).toEqual([{ id: 'late', invoiceNumber: 'INV-late', customerName: 'Nama p1', outstanding: 100, daysOverdue: 91, dueDate: '2411-10-01' }]);
  });
});
