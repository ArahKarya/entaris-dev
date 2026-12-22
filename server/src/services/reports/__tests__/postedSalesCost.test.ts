import { describe, expect, it } from 'vitest';
import { aggregatePostedCost, type PostedLineRow } from '../postedSalesCost';

const line = (over: Partial<PostedLineRow>): PostedLineRow => ({
  invoice_id: 'inv-1', invoice_number: 'SI-1', potongan: '0', biaya_lain: '0', header_tax_pct: '0', grand_total: '0',
  amount: '0', tax_pct: '0', pph_pct: '0', quantity: '0', inventory_item_id: 'item-a', note_cost: null, legacy_posted: false,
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
      line({ amount: '1000', grand_total: '1000', quantity: '10', legacy_posted: true }),
      line({ invoice_id: 'inv-2', invoice_number: 'SI-2', amount: '500', grand_total: '500', quantity: '5' }),
    ], [{ item_id: 'item-a', cost: '600' }], [{ item_id: 'item-a', quantity: '2', revenue: '200', cost: '120' }]);
    const a = items.get('item-a')!;
    expect(a.salesCogs.toFixed(2)).toBe('600.00');
    expect([a.totalLines, a.postedLines]).toEqual([2, 1]);
    expect([a.returnedQty.toFixed(3), a.returnRevenue.toFixed(2), a.returnCogs.toFixed(2)]).toEqual(['2.000', '200.00', '120.00']);
  });

  it('lists an invoice whose lines do not add up to its total and still splits its revenue', () => {
    const { items, invoiceTotalMismatch } = aggregatePostedCost([line({ amount: '1000', grand_total: '900', quantity: '1' })], [], []);
    expect(invoiceTotalMismatch).toEqual(['SI-1']);
    expect(items.get('item-a')!.salesRevenue.toFixed(2)).toBe('1000.00');
  });

  it('gives a SKU with only a return in the period its own row', () => {
    const { items } = aggregatePostedCost([], [], [{ item_id: 'item-b', quantity: '3', revenue: '300', cost: '150' }]);
    expect(items.get('item-b')!.salesRevenue.toFixed(2)).toBe('0.00');
    expect(items.get('item-b')!.returnCogs.toFixed(2)).toBe('150.00');
  });
});
