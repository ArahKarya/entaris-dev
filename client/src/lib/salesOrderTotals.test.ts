import { describe, expect, it } from 'vitest';
import { storedSoPph, storedSoTax } from './salesOrderTotals';

describe('storedSoTax', () => {
  it('reads PPN on the lines before the header discount (current formula)', () => {
    // 10 jt - 1 jt + PPN 11% of 10 jt = 10,1 jt
    expect(storedSoTax({ subtotal: '10000000', potongan: '1000000', biayaLain: '0', grandTotal: '10100000' })).toBe(1100000);
  });

  it('reads PPN and PPh of an order with PPh on some lines', () => {
    // 1.000 + PPN 110 - PPh 2% of 600 - 100 + 50
    const so = { subtotal: '1000', potongan: '100', biayaLain: '50', grandTotal: '1048', items: [{ amount: '600', pphPct: '2' }, { amount: '400', pphPct: '0' }] };
    expect([storedSoTax(so), storedSoPph(so)]).toEqual([110, 12]);
    expect(storedSoPph({ items: [{ amount: '600' }] })).toBe(0);
  });

  it('keeps other costs out of the PPN', () => {
    expect(storedSoTax({ subtotal: 1000, potongan: 0, biayaLain: 50, grandTotal: 1160 })).toBe(110);
  });

  it('shows 0 for a legacy SO whose discount exceeded the subtotal', () => {
    // old route: afterDisc clamped to 0, tax 0, grandTotal 0
    expect(storedSoTax({ subtotal: 1000000, potongan: 1500000, biayaLain: 0, grandTotal: 0 })).toBe(0);
    expect(storedSoTax({ subtotal: 1000000, potongan: 1500000, biayaLain: 20000, grandTotal: 20000 })).toBe(0);
  });

  it('reads a legacy SO taxed after the discount', () => {
    // old formula: (1.000.000 - 100.000) × 11% = 99.000
    expect(storedSoTax({ subtotal: 1000000, potongan: 100000, biayaLain: 0, grandTotal: 999000 })).toBe(99000);
  });
});
