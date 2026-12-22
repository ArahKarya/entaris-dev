import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  agingBucketOf, assembleAging, documentAge, payableDocumentsSql, payableOpeningsSql, receivableDocumentsSql,
  receivableOpeningsSql, type AgingDocument, type AgingInput,
} from '../agingAsOf';

const D = (n: number) => new Prisma.Decimal(n);
const flat = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');

const doc = (id: string, partyId: string, outstanding: number, over: Partial<AgingDocument> = {}): AgingDocument => ({
  id, number: `INV-${id}`, partyId, partyName: `Nama ${partyId}`, day: '2409-03-01', dueDay: null,
  age: { from: '2409-03-01', days: 30, bucket: 'd1to30' },
  grandTotal: D(outstanding), payments: D(0), deposits: D(0), returns: D(0), adjustments: D(0),
  outstanding: D(outstanding), storedOutstanding: D(outstanding), ...over,
});

const input = (over: Partial<AgingInput> = {}): AgingInput => ({
  side: 'RECEIVABLE', asOf: '2409-03-31', documents: [], openings: [],
  adjustments: new Map(), gl: new Map(), names: new Map(), ...over,
});

describe('the age rule', () => {
  it('buckets: 0 or less not yet due, then 1-30, 31-60, 61-90, over 90', () => {
    expect([-5, 0, 1, 30, 31, 60, 61, 90, 91].map(agingBucketOf)).toEqual(
      ['current', 'current', 'd1to30', 'd1to30', 'd31to60', 'd31to60', 'd61to90', 'd61to90', 'over90'],
    );
  });

  it('counts WIB business days from the due date, stored at UTC or local midnight', () => {
    const date = new Date('2409-02-20T03:00:00.000Z');
    expect(documentAge('2409-03-10', { date, dueDate: new Date('2409-03-10T00:00:00.000Z') })).toEqual({ from: '2409-03-10', days: 0, bucket: 'current' });
    expect(documentAge('2409-03-10', { date, dueDate: new Date('2409-03-09T17:00:00.000Z') })).toEqual({ from: '2409-03-10', days: 0, bucket: 'current' });
    expect(documentAge('2409-03-11', { date, dueDate: new Date('2409-03-10T00:00:00.000Z') }).bucket).toBe('d1to30');
  });

  it('counts from the document date without a due date; 23:30 WIB still belongs to that day', () => {
    expect(documentAge('2409-03-10', { date: new Date('2409-02-01T16:30:00.000Z'), dueDate: null })).toEqual({ from: '2409-02-01', days: 37, bucket: 'd31to60' });
  });
});

describe('assembleAging', () => {
  it('ties each party to its GL with a difference row and totals the GL', () => {
    const r = assembleAging(input({
      documents: [doc('i1', 'p1', 600), doc('i2', 'p1', 400, { age: { from: '2409-01-01', days: 89, bucket: 'd61to90' } })],
      openings: [{ partyId: 'p2', partyName: 'Nama p2', amount: D(50), day: '2409-01-01' }],
      adjustments: new Map([['p3', D(20)]]),
      gl: new Map<string | null, Prisma.Decimal>([['p1', D(900)], ['p2', D(50)], ['p3', D(20)], [null, D(7)]]),
      names: new Map([['p3', 'Nama p3']]),
    }));
    expect(r.parties.map((p) => [p.partyId, p.name, p.documentsTotal.toNumber(), p.opening.toNumber(), p.adjustments.toNumber(), p.difference.toNumber(), p.gl.toNumber(), p.total.toNumber()])).toEqual([
      ['p1', 'Nama p1', 1000, 0, 0, -100, 900, 900],
      ['p2', 'Nama p2', 0, 50, 0, 0, 50, 50],
      ['p3', 'Nama p3', 0, 0, 20, 0, 20, 20],
      [null, null, 0, 0, 0, 7, 7, 7],
    ]);
    expect(r.parties[0].buckets.d1to30.toNumber()).toBe(600);
    expect(r.parties[0].buckets.d61to90.toNumber()).toBe(400);
    // The opening ages from the cut-over day: 1 January to 31 March is 89 days.
    expect(r.parties[1].buckets.d61to90.toNumber()).toBe(50);
    expect(r.parties[1].openingDay).toBe('2409-01-01');
    expect({ gl: r.totals.gl.toNumber(), difference: r.totals.difference.toNumber(), documents: r.totals.documents.toNumber() })
      .toEqual({ gl: 977, difference: -93, documents: 1000 });
    expect(r.totals.buckets.d61to90.toNumber()).toBe(450);
  });

  it('keeps two parties of the same name apart, sorted by name then id', () => {
    const r = assembleAging(input({
      documents: [doc('i1', 'b', 1, { partyName: 'Sama' }), doc('i2', 'a', 2, { partyName: 'Sama' }), doc('i3', 'c', 3, { partyName: 'Awal' })],
      gl: new Map([['a', D(2)], ['b', D(1)], ['c', D(3)]]),
    }));
    expect(r.parties.map((p) => [p.partyId, p.name])).toEqual([['c', 'Awal'], ['a', 'Sama'], ['b', 'Sama']]);
  });

  it('leaves out a party with nothing anywhere and ages an opening from its cut-over day', () => {
    const r = assembleAging(input({
      openings: [{ partyId: 'p1', partyName: 'Nama p1', amount: D(10), day: '2408-12-01' }],
      adjustments: new Map([['p2', D(0)]]),
      gl: new Map([['p1', D(10)], ['p2', D(0)]]),
    }));
    expect(r.parties.map((p) => p.partyId)).toEqual(['p1']);
    expect(r.parties[0].buckets.over90.toNumber()).toBe(10);
  });
});

describe('aging SQL', () => {
  it('rebuilds invoices from active, dated rows only and never reads a cancelled invoice', () => {
    const lt = new Date('2409-03-31T17:00:00.000Z');
    const sql = receivableDocumentsSql('2409-03-31', lt, { partyIds: ['p1'] }, false);
    const text = flat(sql);
    expect(text).toContain("si.status NOT IN ('Draft', 'Cancelled')");
    expect(text).toContain("pa.is_cancelled = false AND pa.invoice_type = 'SalesInvoice' AND pa.allocation_date <= ?");
    expect(text).toContain('cda.is_cancelled = false AND cda.applied_at < ?');
    expect(text).toContain("sr.status <> 'Cancelled' AND sr.date < ?");
    expect(text).toContain('SUM(sr.ar_reduced_amount)');
    expect(text).toContain("aj.status = 'Submitted' AND aj.date < ?");
    expect(text).toContain('si.party_id IN (?');
    expect(sql.values).toEqual(expect.arrayContaining([lt, '2409-03-31', 'p1', false]));
  });

  it('opening as of the date = what is left plus what Receive payments took after it', () => {
    const sql = receivableOpeningsSql('2409-03-31', {});
    const text = flat(sql);
    expect(text).toContain('p.opening_outstanding - p.opening_payable + COALESCE(later.amount, 0)');
    expect(text).toContain('pa.is_cancelled = false AND pa.allocation_date > ?');
    expect(text).toContain(`p."partyType" IN ('Customer', 'Both')`);
    expect(sql.values).toEqual(['2409-03-31', 'OpeningReceivable', 'OpeningUnassigned']);
  });

  it('rebuilds purchase invoices at the grand total of the day from active, dated rows only', () => {
    const lt = new Date('2410-03-12T17:00:00.000Z');
    const sql = payableDocumentsSql('2410-03-12', lt, { partyIds: ['s1'] }, true);
    const text = flat(sql);
    expect(text).toContain("pi.status NOT IN ('Draft', 'Cancelled') AND pi.date < ?");
    // A revision dated after asOf is taken back off the grand total.
    expect(text).toContain("r.status = 'Active' AND COALESCE(je.date, r.created_at) >= ?");
    expect(text).toContain('(d.grand_total - COALESCE(rev.amount, 0))::text AS "grandTotal"');
    // A revision credit's rows cancelled by a later release count until the release.
    expect(text).toContain('WHERE (pa.is_cancelled = false OR (pa.cancelled_at >= ? AND pa.payment_id IN (SELECT r.credit_payment_id FROM purchase_invoice_revisions r WHERE r.credit_payment_id IS NOT NULL))) AND pa.invoice_type = \'PurchaseInvoice\' AND pa.allocation_date <= ?');
    expect(text).toContain('vda.is_cancelled = false AND vda.applied_at < ?');
    expect(text).toContain("pr.status = 'Submitted' AND pr.date < ?");
    expect(text).toContain('SUM(pr.ap_reduced_amount)');
    expect(text).toContain("'0' AS adjustments");
    expect(text).toContain('pi.party_id IN (?');
    expect(sql.values).toEqual(expect.arrayContaining([lt, '2410-03-12', 's1', true]));
  });

  it('opening payable as of the date: the subledger rule per party type plus what Pay payments took after it', () => {
    const sql = payableOpeningsSql('2410-03-31', {});
    const text = flat(sql);
    expect(text).toContain(`WHEN p."partyType" = 'Supplier' THEN p.opening_outstanding - p.opening_receivable + COALESCE(later.payable, 0) + COALESCE(later.unassigned, 0)`);
    expect(text).toContain('ELSE p.opening_payable + COALESCE(later.payable, 0) END');
    expect(text).toContain('pa.is_cancelled = false AND pa.allocation_date > ?::date AND pa.invoice_type IN (?, ?)');
    expect(text).toContain(`p."partyType" IN ('Supplier', 'Both')`);
    expect(sql.values).toEqual(['OpeningPayable', 'OpeningUnassigned', '2410-03-31', 'OpeningPayable', 'OpeningUnassigned']);
  });
});
