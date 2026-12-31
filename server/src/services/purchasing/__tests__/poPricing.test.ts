import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { poNetUnitPrice, poReceiptUnitCost, receiptPriceBeforeVat, sameUnit, type PoReceiptLine } from '../poPricing';

const kg = (extra: Partial<{ estimatedRate: number; discount: number; unit: string; inventoryItemId: string | null } & Pick<PoReceiptLine, 'taxPct' | 'vatTreatment' | 'vatSharePct'>> = {}) => ({
  estimatedRate: 6_000, discount: 5, unit: 'Kg', inventoryItemId: 'item-1', taxPct: 0, vatTreatment: null, vatSharePct: null, ...extra,
});

describe('poNetUnitPrice', () => {
  it('takes the line discount off the estimated rate (E5-R8 acceptance: 6.000 less 5% = 5.700)', () => {
    expect(poNetUnitPrice({ estimatedRate: 6_000, discount: 5 }).toFixed(6)).toBe('5700.000000');
  });

  it('reads Prisma decimals and strings, and a missing discount as 0', () => {
    expect(poNetUnitPrice({ estimatedRate: new Prisma.Decimal('11500.00'), discount: null }).toNumber()).toBe(11_500);
    expect(poNetUnitPrice({ estimatedRate: '1000', discount: '12.5' }).toNumber()).toBe(875);
  });

  it('rounds to the unit-cost scale (6 dp)', () => {
    expect(poNetUnitPrice({ estimatedRate: 1_234.57, discount: 3.33 }).toFixed(8)).toBe('1193.45881900');
    expect(poNetUnitPrice({ estimatedRate: 1_000, discount: 33.3333333 }).toFixed(8)).toBe('666.66666700');
  });
});

describe('sameUnit', () => {
  it('ignores case and surrounding spaces only', () => {
    expect(sameUnit('Kg', ' kg ')).toBe(true);
    expect(sameUnit('Ton', 'Kg')).toBe(false);
  });
});

describe('poReceiptUnitCost', () => {
  const receipt = { unit: 'kg', inventoryItemId: 'item-1' };

  it('prices a receipt line of the same unit and item at the net PO price', () => {
    expect(poReceiptUnitCost(kg(), receipt, 'UNSET')?.toNumber()).toBe(5_700);
  });

  it('a PO line without an inventory item prices any item in the same unit', () => {
    expect(poReceiptUnitCost(kg({ inventoryItemId: null }), { unit: 'Kg', inventoryItemId: 'item-9' }, 'UNSET')?.toNumber()).toBe(5_700);
  });

  it('does not apply across units (no conversion: a price per ton must not value kg)', () => {
    expect(poReceiptUnitCost(kg({ unit: 'Ton', estimatedRate: 6_000_000 }), receipt, 'UNSET')).toBeNull();
  });

  it('does not apply to another inventory item', () => {
    expect(poReceiptUnitCost(kg({ inventoryItemId: 'item-2' }), receipt, 'UNSET')).toBeNull();
  });

  it('does not apply when the net price is 0 (no rate, or a 100% discount)', () => {
    expect(poReceiptUnitCost(kg({ estimatedRate: 0 }), receipt, 'UNSET')).toBeNull();
    expect(poReceiptUnitCost(kg({ discount: 100 }), receipt, 'UNSET')).toBeNull();
  });

  it.each([
    ['NON_CREDITABLE', 'PKP', 6_327],
    ['CREDITABLE', 'PKP', 5_700],
    ['SHARED', 'PKP', 5_950.8],
    ['CREDITABLE', 'NON_PKP', 6_327],
    [null, 'PKP', 5_700],
    [null, 'NON_PKP', 5_700],
    ['NON_CREDITABLE', 'UNSET', 5_700],
  ] as const)('adds the VAT that is not credited: %s, %s', (vatTreatment, regime, expected) => {
    const poLine = kg({ taxPct: 11, vatTreatment, vatSharePct: vatTreatment === 'SHARED' ? 60 : null });
    expect(poReceiptUnitCost(poLine, receipt, regime)?.toNumber()).toBe(expected);
  });
});

describe('receiptPriceBeforeVat', () => {
  const receipt = { unit: 'kg', inventoryItemId: 'item-1' };
  const price = (locked: number, poLine: PoReceiptLine | null) => receiptPriceBeforeVat(locked, receipt, poLine).toNumber();

  it('takes the uncredited VAT out of a price that came from the order', () => {
    expect(price(6_327, kg({ taxPct: 11, vatTreatment: 'NON_CREDITABLE' }))).toBe(5_700);
    expect(price(5_950.8, kg({ taxPct: 11, vatTreatment: 'SHARED', vatSharePct: 60 }))).toBe(5_700);
    expect(price(6_327, kg({ taxPct: 11, vatTreatment: 'CREDITABLE' }))).toBe(5_700);
  });

  it('keeps a typed price, a price of an order without a treatment and a line without an order', () => {
    expect(price(6_000, kg({ taxPct: 11, vatTreatment: 'NON_CREDITABLE' }))).toBe(6_000);
    expect(price(5_700, kg({ taxPct: 11 }))).toBe(5_700);
    expect(price(6_327, null)).toBe(6_327);
  });
});
