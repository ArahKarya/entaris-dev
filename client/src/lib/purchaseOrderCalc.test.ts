import { describe, expect, it } from 'vitest';
import { computePoLine, computePoTotals, paymentTermLabel, poDueDate, poNetPrice, round2, sameUnit } from './purchaseOrderCalc';

describe('round2 (half-up like decimal.js)', () => {
  it('rounds binary-float edge cases up', () => {
    expect(round2(33.335)).toBe(33.34);
    expect(round2(1.005)).toBe(1.01);
    expect(round2(2.675)).toBe(2.68);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(NaN)).toBe(0);
  });
});

describe('computePoLine — mirrors server purchaseOrderCalc', () => {
  it('discount then PPN on the net, each step rounded', () => {
    // gross 33.335 → 33.34 ; net 30.0015 → 30.00 ; ppn 11% → 3.30
    expect(computePoLine({ quantity: 1, estimatedRate: 33.335, discount: 10, taxPct: 11 })).toEqual({
      gross: 33.34, net: 30, discountAmount: 3.34, taxAmount: 3.3, amount: 33.3,
    });
  });
  it('same numbers as the server test (3 × 12.345,67, 7,5% disc, 11% PPN)', () => {
    const l = computePoLine({ quantity: 3, estimatedRate: 12345.67, discount: 7.5, taxPct: 11 });
    // 37037.01 × 0.925 = 34259.23425 → 34259.23 ; ppn 3768.5153 → 3768.52
    expect(l.net).toBe(34259.23);
    expect(l.taxAmount).toBe(3768.52);
    expect(l.amount).toBe(38027.75);
  });
});

describe('computePoTotals', () => {
  it('multiple PPN rates + other costs', () => {
    const t = computePoTotals(
      [
        { quantity: 10, estimatedRate: 100000, discount: 5, taxPct: 11 },
        { quantity: 4, estimatedRate: 250000, taxPct: 12 },
        { quantity: 1, estimatedRate: 50000 },
      ],
      75000,
    );
    expect(t).toMatchObject({ subtotal: 2050000, discountTotal: 50000, taxTotal: 224500, otherCosts: 75000, grandTotal: 2299500 });
  });
  it('blank rows count as zero', () => {
    expect(computePoTotals([{ quantity: 0, estimatedRate: 0 }]).grandTotal).toBe(0);
  });
});

describe('payment terms', () => {
  it('labels presets and computes the due date', () => {
    expect(paymentTermLabel(0)).toBe('Tunai');
    expect(paymentTermLabel(30)).toBe('30 hari');
    expect(paymentTermLabel(null)).toBe('—');
    expect(poDueDate('2026-10-04T00:00:00.000Z', 30)).toBe('2026-11-03');
    expect(poDueDate('2026-10-04', null)).toBeNull();
  });
});

describe('paymentTermLabel in English', () => {
  it('follows the UI language', async () => {
    const { default: i18n } = await import('@/i18n');
    await i18n.changeLanguage('en');
    try {
      expect(paymentTermLabel(0)).toBe('Cash');
      expect(paymentTermLabel(1)).toBe('1 day');
      expect(paymentTermLabel(30)).toBe('30 days');
    } finally {
      await i18n.changeLanguage('id');
    }
  });
});

describe('poNetPrice — mirrors server poNetUnitPrice (E5-R8)', () => {
  it('takes the line discount off the rate, before PPN', () => {
    expect(poNetPrice({ estimatedRate: 6000, discount: 5 })).toBe(5700);
    expect(poNetPrice({ estimatedRate: '11500.00', discount: null })).toBe(11500);
    expect(poNetPrice({ estimatedRate: 1000, discount: '12.5' })).toBe(875);
  });

  it('is 0 without a rate or with a 100% discount', () => {
    expect(poNetPrice({ estimatedRate: null })).toBe(0);
    expect(poNetPrice({ estimatedRate: 6000, discount: 100 })).toBe(0);
  });

  it('sameUnit ignores case and surrounding spaces only', () => {
    expect(sameUnit('Kg', ' kg')).toBe(true);
    expect(sameUnit('Ton', 'Kg')).toBe(false);
  });
});
