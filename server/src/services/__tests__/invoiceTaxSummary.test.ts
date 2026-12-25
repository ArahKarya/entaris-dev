import { describe, expect, it } from 'vitest';
import { invoiceTaxSummary } from '../invoiceTaxSummary';
import { computePurchaseItem } from '../purchaseInvoiceCalc';

/** A purchase line as the submit stores it: `amount` holds PPN, PPh and the deduction. */
const purchaseLine = (l: { quantity: number; rate: number; discount?: number; taxPct?: number; pphPct?: number; potonganItem?: number }) => ({
  discount: 0, taxPct: 0, pphPct: 0, potonganItem: 0, ...l, amount: computePurchaseItem(l).hargaAkhir,
});

const numbers = (s: ReturnType<typeof invoiceTaxSummary>) =>
  ({ subtotal: s.subtotal.toNumber(), ppn: s.ppn.toNumber(), pph: s.pph.toNumber(), perLine: s.perLine });

describe('invoiceTaxSummary (S14 #7)', () => {
  it('purchase: PPN and PPh come from the amount before tax, and the figures add up to the Grand Total', () => {
    const line = purchaseLine({ quantity: 1, rate: 4_800_000, taxPct: 11, pphPct: 2 });
    expect(line.amount.toNumber()).toBe(5_232_000);
    const s = invoiceTaxSummary('purchase', { taxPct: 0, grandTotal: 5_232_000, items: [line] });
    expect(numbers(s)).toEqual({ subtotal: 4_800_000, ppn: 528_000, pph: 96_000, perLine: true });
    expect(s.subtotal.plus(s.ppn).minus(s.pph).toNumber()).toBe(5_232_000);
  });

  it('purchase: discount lowers the base, the deduction does not', () => {
    const lines = [
      purchaseLine({ quantity: 600, rate: 6_800, discount: 10, taxPct: 11, potonganItem: 50_000 }),
      purchaseLine({ quantity: 3, rate: 1_000, potonganItem: 500 }),
    ];
    const s = invoiceTaxSummary('purchase', { taxPct: 0, grandTotal: 0, items: lines });
    expect(numbers(s)).toEqual({ subtotal: 3_675_000, ppn: 403_920, pph: 0, perLine: true });
    const potongan = 50_500;
    const total = lines.reduce((sum, l) => sum + l.amount.toNumber(), 0);
    expect(s.subtotal.plus(s.ppn).minus(potongan).toNumber()).toBe(total);
  });

  it('purchase: rounds per line, as the posted line does', () => {
    const lines = [1, 2, 3].map(() => purchaseLine({ quantity: 1, rate: 0.05, taxPct: 11 }));
    expect(invoiceTaxSummary('purchase', { taxPct: 0, grandTotal: 0, items: lines }).ppn.toNumber()).toBe(0.03);
  });

  it('sales: the line amount is the base already; PPN and PPh round once per invoice', () => {
    const items = [
      { quantity: 1, rate: 1, amount: 1_000_000, taxPct: 11, pphPct: 0 },
      { quantity: 1, rate: 1, amount: 500_000, taxPct: 0, pphPct: 2 },
    ];
    expect(numbers(invoiceTaxSummary('sales', { taxPct: 0, grandTotal: 0, items })))
      .toEqual({ subtotal: 1_500_000, ppn: 110_000, pph: 10_000, perLine: true });
    const small = [1, 2, 3].map(() => ({ quantity: 1, rate: 0.05, amount: 0.05, taxPct: 11, pphPct: 0 }));
    expect(invoiceTaxSummary('sales', { taxPct: 0, grandTotal: 0, items: small }).ppn.toNumber()).toBe(0.02);
  });

  it.each(['sales', 'purchase'] as const)('%s: an old invoice with one header rate taxes its lines, not the Grand Total after other costs', (side) => {
    const items = [{ quantity: 10, rate: 100_000, discount: 0, amount: 1_000_000, taxPct: 0, pphPct: 0, potonganItem: 0 }];
    // 1,000,000 + 110,000 - 60,000 potongan + 10,000 biaya lain
    expect(numbers(invoiceTaxSummary(side, { taxPct: 11, grandTotal: 1_060_000, items })))
      .toEqual({ subtotal: 1_000_000, ppn: 110_000, pph: 0, perLine: false });
  });

  it('an old invoice without lines takes the tax out of its Grand Total', () => {
    expect(numbers(invoiceTaxSummary('purchase', { taxPct: 11, grandTotal: 222, items: [] })))
      .toEqual({ subtotal: 200, ppn: 22, pph: 0, perLine: false });
  });

  it('without tax the subtotal is the amount before the deduction', () => {
    const items = [purchaseLine({ quantity: 2, rate: 1_000, potonganItem: 300 })];
    expect(numbers(invoiceTaxSummary('purchase', { taxPct: 0, grandTotal: 1_700, items })))
      .toEqual({ subtotal: 2_000, ppn: 0, pph: 0, perLine: false });
  });
});
