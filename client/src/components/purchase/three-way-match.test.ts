import { describe, expect, it } from 'vitest';
import { notificationLink } from '@/lib/notificationNav';
import {
  describeMatchLine,
  withoutUnpriced,
  lineStatusMeta,
  softVarianceCount,
  overallStatusMeta,
  type MatchLine,
  type MatchResult,
} from './three-way-match';

const line = (patch: Partial<MatchLine> = {}): MatchLine => ({
  key: 'l1',
  itemName: 'Gabah',
  unit: 'Kg',
  invoiceQty: 100,
  invoiceUnitPrice: 5150,
  receiptQty: 100,
  sttNumber: 'STT-1',
  poItemId: 'poi1',
  poNumber: 'PO-1',
  orderedQty: 100,
  poUnitPrice: 5000,
  status: 'match',
  qtyDiff: 0,
  qtyDiffPct: 0,
  overOrderedQty: null,
  priceDiff: 150,
  priceDiffPct: 3,
  priceVarianceAmount: 15000,
  ...patch,
});

describe('three-way match status mapping', () => {
  it('maps line statuses to Indonesian labels and tones', () => {
    expect(lineStatusMeta('match')).toEqual({ label: 'Sesuai', tone: 'success' });
    expect(lineStatusMeta('qty')).toEqual({ label: 'Selisih qty', tone: 'warning' });
    expect(lineStatusMeta('price')).toEqual({ label: 'Selisih harga', tone: 'warning' });
    expect(lineStatusMeta('qty_price').label).toBe('Selisih qty & harga');
    expect(lineStatusMeta('unlinked').tone).toBe('neutral');
  });

  it('maps the overall badge', () => {
    expect(overallStatusMeta('match').label).toBe('Sesuai');
    expect(overallStatusMeta('variance')).toEqual({ label: 'Ada selisih', tone: 'warning' });
    expect(overallStatusMeta('unlinked').tone).toBe('neutral');
  });

  it('describes price variance with amount and %', () => {
    const [text] = describeMatchLine(line({ status: 'price' }));
    expect(text).toContain('Harga invoice');
    expect(text).toContain('(+3%)');
    expect(text).toMatch(/total \+Rp\s15\.000/);
  });

  it('describes qty variance and over-ordered qty; nothing for a matched line', () => {
    const out = describeMatchLine(line({ status: 'qty', qtyDiff: -2.5, qtyDiffPct: -2.5, overOrderedQty: 5 }));
    expect(out[0]).toContain('-2,5 Kg (-2,5%)');
    expect(out[1]).toContain('Melebihi qty PO');
    expect(describeMatchLine(line({ status: 'match' }))).toEqual([]);
  });
});

describe('po_overdue notification link', () => {
  it('opens the PO drawer via ?po=', () => {
    expect(notificationLink({ type: 'po_overdue', metadata: { purchaseOrderId: 'abc' } })).toBe(
      '/purchase-orders?po=abc',
    );
    expect(notificationLink({ type: 'po_overdue' })).toBe('/purchase-orders');
  });
});

describe('softVarianceCount (soft match rules)', () => {
  const result = (lines: MatchLine[]): MatchResult => ({
    status: 'variance', tolerance: { qtyPct: 0, pricePct: 2 }, lines,
    summary: { lines: lines.length, matched: 0, qtyVariance: 0, priceVariance: 0, unlinked: 0, priceVarianceAmount: 0 },
  });

  it('counts a price above the PO, not one below it, and an over-billed PO line once', () => {
    expect(softVarianceCount(result([
      line({ key: 'up', status: 'price' }),
      line({ key: 'down', status: 'price', priceDiff: -300, invoiceUnitPrice: 4700 }),
      line({ key: 'a', poItemId: 'poi2', status: 'qty', priceDiff: 0, overOrderedQty: 50, otherBilledQty: 80 }),
      line({ key: 'b', poItemId: 'poi2', status: 'qty', priceDiff: 0, overOrderedQty: 50, otherBilledQty: 80 }),
    ]))).toBe(2);
    expect(softVarianceCount(null)).toBe(0);
  });

  it('names what other invoices billed in the over-billing detail', () => {
    const details = describeMatchLine(line({ status: 'qty', priceDiff: 0, qtyDiff: 0, overOrderedQty: 50, otherBilledQty: 80 }));
    expect(details.join(' ')).toMatch(/Invoice lain sudah menagih 80/);
  });
});

describe('PPN and a price that is not typed yet (S14 #52)', () => {
  const summary = { lines: 1, matched: 0, qtyVariance: 0, priceVariance: 1, taxVariance: 1, unlinked: 0, priceVarianceAmount: -680_000 };
  const result = (l: MatchLine): MatchResult => ({ status: 'variance', tolerance: { qtyPct: 0, pricePct: 2 }, lines: [l], summary });
  const empty = line({ key: 'gri-1', status: 'price', invoiceUnitPrice: 0, priceDiff: -6800, priceDiffPct: -100, invoiceTaxPct: 0, poTaxPct: 11, taxDiffPct: -11 });

  it('names both PPN percentages', () => {
    expect(lineStatusMeta('tax')).toEqual({ label: 'Selisih PPN', tone: 'warning' });
    expect(describeMatchLine(line({ status: 'tax', invoiceTaxPct: 0, poTaxPct: 11, taxDiffPct: -11 }))).toEqual(['PPN Invoice 0% vs PO 11%']);
  });

  it('shows no -100% while the price is empty', () => {
    const out = withoutUnpriced(result(empty), new Set(['gri-1']))!;
    expect(out).toMatchObject({ status: 'no_price', summary: { priceVariance: 0, taxVariance: 0, qtyVariance: 0 } });
    expect(lineStatusMeta(out.lines[0].status).label).toBe('Harga belum diisi');
    expect(describeMatchLine(out.lines[0])).toEqual([]);
  });

  it('keeps a quantity difference and leaves priced lines alone', () => {
    expect(withoutUnpriced(result({ ...empty, status: 'qty_price' }), new Set(['gri-1']))).toMatchObject({ status: 'variance', lines: [{ status: 'qty' }] });
    const priced = result(empty);
    expect(withoutUnpriced(priced, new Set())).toBe(priced);
  });
});
