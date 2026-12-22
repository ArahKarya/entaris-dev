import { describe, expect, it } from 'vitest';
import { BusinessError } from '../../utils/errors';
import {
  SALES_DOC_TOTAL_NEGATIVE, assertSalesDocTotals, computeTotals, lineAmount, resolveItems, salesDocTotals,
} from '../salesDocTotals';
import Decimal from 'decimal.js';

const JT = 1_000_000;

function refusal(fn: () => unknown): BusinessError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BusinessError);
    return e as BusinessError;
  }
  throw new Error('expected a refusal');
}

describe('salesDocTotals (E4-R12)', () => {
  it('takes PPN on the lines before the header discount: 10 jt - 1 jt + PPN 11% = 10,1 jt', () => {
    const t = computeTotals([{ amount: 10 * JT, taxPct: 11 }], 1 * JT, 0);
    expect(t).toEqual({ subtotal: 10 * JT, taxAmount: 1.1 * JT, pphAmount: 0, grandTotal: 10.1 * JT });
  });

  it('subtracts PPh and adds biaya lain', () => {
    const t = salesDocTotals([{ amount: 1000, taxPct: 11, pphPct: 2 }, { amount: 500 }], 100, 50);
    expect(t.taxAmount.toNumber()).toBe(110);
    expect(t.pphAmount.toNumber()).toBe(20);
    expect(t.grandTotal.toNumber()).toBe(1540);
  });

  it('refuses a discount above the subtotal: 1 jt - 1,5 jt', () => {
    const e = refusal(() => computeTotals([{ amount: 1 * JT }], 1.5 * JT, 0));
    expect(e.code).toBe(SALES_DOC_TOTAL_NEGATIVE);
    expect(e.message).toBe('Potongan Rp 1500000.00 melebihi subtotal Rp 1000000.00.');
  });

  it('refuses a negative total from a negative biaya lain or PPh', () => {
    expect(refusal(() => computeTotals([{ amount: 1000 }], 0, -1001)).code).toBe(SALES_DOC_TOTAL_NEGATIVE);
    expect(refusal(() => computeTotals([{ amount: 1000, pphPct: 100 }], 500, 0)).code).toBe(SALES_DOC_TOTAL_NEGATIVE);
  });

  it('accepts a total of exactly 0 and a discount equal to the subtotal', () => {
    expect(computeTotals([{ amount: 1000 }], 1000, 0).grandTotal).toBe(0);
    expect(() => assertSalesDocTotals({ subtotal: new Decimal(0), grandTotal: new Decimal(0) }, 0)).not.toThrow();
  });

  it('rounds the line amount half up to cents, the same way for every document', () => {
    expect(lineAmount(3, '33.335', 0).toNumber()).toBe(100.01);
    expect(lineAmount(10, 1000, 12.5).toNumber()).toBe(8750);
    expect(resolveItems([{ itemName: 'x', quantity: 3, rate: '33.335' }])[0].amount).toBe(100.01);
  });
});
