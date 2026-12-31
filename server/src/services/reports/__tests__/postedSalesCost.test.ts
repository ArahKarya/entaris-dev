import { describe, expect, it } from 'vitest';
import { aggregatePostedCost, type PostedLineRow } from '../postedSalesCost';

const line = (over: Partial<PostedLineRow>): PostedLineRow => ({
  invoice_id: 'inv-1', invoice_number: 'SI-1', potongan: '0', biaya_lain: '0', header_tax_pct: '0', grand_total: '0',
  amount: '0', tax_pct: '0', pph_pct: '0', quantity: '0', inventory_item_id: 'item-a', note_cost: null, posted_elsewhere: false,
  ...over,
});

describe('aggregatePostedCost (E3-R14)', () => {
  it('splits the header potongan over every line, service lines included, and keeps only stock lines', () => {
    const invoice = { potongan: '5000000', grand_total: '95000000' };
    const { items, invoiceTotalMismatch } = aggregatePostedCost([
      line({ ...invoice, amount: '80000000', quantity: '800', note_cost: '8000000' }),
      line({ ...invoice, amount: '20000000', quantity: '1', inventory_item_id: null }),
    ], [], []);
    const a = items.get('item-a')!;
    expect(invoiceTotalMismatch).toEqual([]);
    expect(a.salesRevenue.toFixed(2)).toBe('76000000.00');
    expect(a.salesCogs.toFixed(2)).toBe('8000000.00');
    expect(a.soldQty.toFixed(3)).toBe('800.000');
    expect([a.totalLines, a.postedLines]).toEqual([1, 1]);
    expect(items.has('null')).toBe(false);
  });

  it('adds the legacy movements per item, counts lines without any posted cost, and subtracts returns', () => {
    const { items } = aggregatePostedCost([
      line({ amount: '1000', grand_total: '1000', quantity: '10', posted_elsewhere: true }),
      line({ invoice_id: 'inv-2', invoice_number: 'SI-2', amount: '500', grand_total: '500', quantity: '5' }),
    ], [{ item_id: 'item-a', cost: '600' }], [{ item_id: 'item-a', quantity: '2', revenue: '200', cost: '120' }]);
    const a = items.get('item-a')!;
    expect(a.salesCogs.toFixed(2)).toBe('600.00');
    expect([a.totalLines, a.postedLines]).toEqual([2, 1]);
    expect([a.returnedQty.toFixed(3), a.returnRevenue.toFixed(2), a.returnCogs.toFixed(2)]).toEqual(['2.000', '200.00', '120.00']);
  });

  it('adds the accrual beside the billed revenue, also for an item without an Invoice in the period', () => {
    const { items } = aggregatePostedCost(
      [line({ amount: '3600', grand_total: '3600', quantity: '40' })], [], [], [],
      [{ item_id: 'item-a', quantity: '-40', revenue: '-3600' }, { item_id: 'item-b', quantity: '5', revenue: '450' }],
    );
    const [a, b] = [items.get('item-a')!, items.get('item-b')!];
    expect([a.salesRevenue, a.accruedRevenue, a.accruedQty].map(Number)).toEqual([3600, -3600, -40]);
    expect([b.salesRevenue, b.accruedRevenue, b.totalLines].map(Number)).toEqual([0, 450, 0]);
  });

  it('lists an invoice whose lines do not add up to its total and still splits its revenue', () => {
    const { items, invoiceTotalMismatch } = aggregatePostedCost([line({ amount: '1000', grand_total: '900', quantity: '1' })], [], []);
    expect(invoiceTotalMismatch).toEqual(['SI-1']);
    expect(items.get('item-a')!.salesRevenue.toFixed(2)).toBe('1000.00');
  });

  it('reports a header-PPN invoice at its DPP, lists the PPN its journal posted as revenue, and returns at DPP', () => {
    // Before per-line PPN: one 100 jt line at 0%, header tax_pct 11, grand total 111 jt.
    const invoice = { header_tax_pct: '11', grand_total: '111000000', amount: '100000000', quantity: '1000', line_id: 'line-1' };
    const { items, invoiceTotalMismatch, headerTaxInRevenue } = aggregatePostedCost(
      [line({ ...invoice, note_cost: '80000000' })],
      [],
      // A return of 100 kg whose net_amount carries its 10% of the posted 111 jt.
      [{ item_id: 'item-a', invoice_line_id: 'line-1', quantity: '100', revenue: '11100000', cost: '8000000' }],
      [line(invoice)],
    );
    const a = items.get('item-a')!;
    expect(invoiceTotalMismatch).toEqual([]);
    expect(headerTaxInRevenue.map((h) => [h.invoiceNumber, h.amount.toFixed(2)])).toEqual([['SI-1', '11000000.00']]);
    expect(a.salesRevenue.toFixed(2)).toBe('100000000.00');
    expect(a.returnRevenue.toFixed(2)).toBe('10000000.00');
  });

  it('gives a SKU with only a return in the period its own row', () => {
    const { items } = aggregatePostedCost([], [], [{ item_id: 'item-b', quantity: '3', revenue: '300', cost: '150' }]);
    expect(items.get('item-b')!.salesRevenue.toFixed(2)).toBe('0.00');
    expect(items.get('item-b')!.returnCogs.toFixed(2)).toBe('150.00');
  });
});
