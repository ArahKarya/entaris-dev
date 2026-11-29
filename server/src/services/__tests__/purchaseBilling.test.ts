import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  PI_RECEIPT_LINE_BILLED, planReceiptBilling, receiptBillingStatus, receiptLineAccrual, receiptLineBillingStatus,
  unbilledRemainder, type ReceiptBillingInput,
} from '../purchaseBilling';

const D = (v: Decimal.Value) => new Decimal(v);

/** STT line 1.000 kg at 5.000 (accrual 5.000.000), nothing billed or returned yet. */
function line(over: Partial<Record<keyof ReceiptBillingInput, Decimal.Value | string | null>> = {}): ReceiptBillingInput {
  return {
    quantity: D((over.quantity as Decimal.Value) ?? 1000),
    lockedUnitCost: D((over.lockedUnitCost as Decimal.Value) ?? 5000),
    qtyInvoiced: D((over.qtyInvoiced as Decimal.Value) ?? 0),
    qtyReturnedUnbilled: D((over.qtyReturnedUnbilled as Decimal.Value) ?? 0),
    accrualReversedOthers: D((over.accrualReversedOthers as Decimal.Value) ?? 0),
    accrualReturned: D((over.accrualReturned as Decimal.Value) ?? 0),
    billedQty: D((over.billedQty as Decimal.Value) ?? 1000),
    mode: (over.mode as ReceiptBillingInput['mode']) ?? undefined,
  };
}

const plain = (p: ReturnType<typeof planReceiptBilling>) => ({
  covered: p.covered.toFixed(3), accrualReversed: p.accrualReversed.toFixed(2), closes: p.closes,
});

describe('planReceiptBilling (E5-R12)', () => {
  it('acceptance: 600 kg partial reverses 3.000.000, then 400 kg closes the line', () => {
    const first = planReceiptBilling(line({ billedQty: 600, mode: 'partial' }));
    expect(plain(first)).toEqual({ covered: '600.000', accrualReversed: '3000000.00', closes: false });

    const second = planReceiptBilling(line({ qtyInvoiced: 600, accrualReversedOthers: 3_000_000, billedQty: 400, mode: 'partial' }));
    expect(plain(second)).toEqual({ covered: '400.000', accrualReversed: '2000000.00', closes: true });
    expect(first.accrualReversed.plus(second.accrualReversed).toFixed(2)).toBe('5000000.00');
  });

  it('final after partials leaves no cent on 2.2.3', () => {
    // 3 kg at 0,335: accrual 1,01; two partial kg reverse 0,34 each (rounded up), the final the rest.
    const base = { quantity: 3, lockedUnitCost: '0.335' };
    const a = planReceiptBilling(line({ ...base, billedQty: 1, mode: 'partial' }));
    const b = planReceiptBilling(line({ ...base, qtyInvoiced: 1, accrualReversedOthers: a.accrualReversed, billedQty: 1, mode: 'partial' }));
    const c = planReceiptBilling(line({
      ...base, qtyInvoiced: 2, accrualReversedOthers: a.accrualReversed.plus(b.accrualReversed), billedQty: 1, mode: 'final',
    }));
    expect([a, b, c].map((p) => p.accrualReversed.toFixed(2))).toEqual(['0.34', '0.34', '0.33']);
    expect(a.accrualReversed.plus(b.accrualReversed).plus(c.accrualReversed).toFixed(2))
      .toBe(receiptLineAccrual(D(3), D('0.335')).toFixed(2));
    expect(c.closes).toBe(true);
  });

  it('an empty mode is final: the whole remainder is covered, as the submit does today', () => {
    expect(plain(planReceiptBilling(line({ billedQty: 1000 })))).toEqual({ covered: '1000.000', accrualReversed: '5000000.00', closes: true });
    expect(plain(planReceiptBilling(line({ billedQty: 1000, mode: null })))).toEqual({ covered: '1000.000', accrualReversed: '5000000.00', closes: true });
  });

  it('refaksi only on a final billing: final 380 of a 400 remainder covers 400; partial 380 covers 380', () => {
    const after600 = { qtyInvoiced: 600, accrualReversedOthers: 3_000_000, billedQty: 380 };
    expect(plain(planReceiptBilling(line({ ...after600, mode: 'final' }))))
      .toEqual({ covered: '400.000', accrualReversed: '2000000.00', closes: true });
    expect(plain(planReceiptBilling(line({ ...after600, mode: 'partial' }))))
      .toEqual({ covered: '380.000', accrualReversed: '1900000.00', closes: false });
  });

  it('a Billed line refuses a new billing with PI_RECEIPT_LINE_BILLED', () => {
    const billed = line({ qtyInvoiced: 1000, accrualReversedOthers: 5_000_000, billedQty: 1 });
    expect(() => planReceiptBilling(billed)).toThrow(expect.objectContaining({ code: PI_RECEIPT_LINE_BILLED }));
    expect(() => planReceiptBilling({ ...billed, mode: 'partial' })).toThrow(expect.objectContaining({ code: PI_RECEIPT_LINE_BILLED }));
    // A line fully returned from the STT has nothing left either.
    expect(() => planReceiptBilling(line({ qtyReturnedUnbilled: 1000, accrualReturned: 5_000_000 })))
      .toThrow(expect.objectContaining({ code: PI_RECEIPT_LINE_BILLED }));
  });

  it('STT returns before billing: the final billing covers what is left and 2.2.3 still ends at 0', () => {
    // 100 kg returned from the STT (500.000 accrual back), 600 billed partially, then the final.
    const partial = planReceiptBilling(line({ qtyReturnedUnbilled: 100, accrualReturned: 500_000, billedQty: 600, mode: 'partial' }));
    expect(plain(partial)).toEqual({ covered: '600.000', accrualReversed: '3000000.00', closes: false });
    const final = planReceiptBilling(line({
      qtyInvoiced: 600, qtyReturnedUnbilled: 100, accrualReturned: 500_000, accrualReversedOthers: 3_000_000, billedQty: 300,
    }));
    expect(plain(final)).toEqual({ covered: '300.000', accrualReversed: '1500000.00', closes: true });
    expect(partial.accrualReversed.plus(final.accrualReversed).plus(500_000).toFixed(2)).toBe('5000000.00');

    // Odd cost: the return reversed a rounded amount, the final takes the exact rest.
    const odd = { quantity: 10, lockedUnitCost: '1.333' };
    const returned = receiptLineAccrual(D(1), D('1.333')); // 1,33
    const p = planReceiptBilling(line({ ...odd, qtyReturnedUnbilled: 1, accrualReturned: returned, billedQty: 4, mode: 'partial' }));
    const f = planReceiptBilling(line({
      ...odd, qtyInvoiced: 4, qtyReturnedUnbilled: 1, accrualReturned: returned, accrualReversedOthers: p.accrualReversed, billedQty: 5,
    }));
    expect(f.covered.toFixed(3)).toBe('5.000');
    expect(returned.plus(p.accrualReversed).plus(f.accrualReversed).toFixed(2)).toBe(receiptLineAccrual(D(10), D('1.333')).toFixed(2));
  });

  it('a quantity past the remainder or not above 0 is a programming error (the hard match rule runs first)', () => {
    expect(() => planReceiptBilling(line({ qtyInvoiced: 600, billedQty: 401, mode: 'partial' }))).toThrow(/exceeds the unbilled remainder/);
    expect(() => planReceiptBilling(line({ qtyInvoiced: 600, billedQty: 401 }))).toThrow(/exceeds the unbilled remainder/);
    expect(() => planReceiptBilling(line({ billedQty: 0, mode: 'partial' }))).toThrow(/must be above 0/);
    expect(() => planReceiptBilling(line({ billedQty: '0.0004', mode: 'partial' }))).toThrow(/must be above 0/);
  });
});

describe('billing status (E5-R12)', () => {
  const q = (quantity: number, qtyInvoiced: number, qtyReturnedUnbilled = 0) => ({
    quantity: D(quantity), qtyInvoiced: D(qtyInvoiced), qtyReturnedUnbilled: D(qtyReturnedUnbilled),
  });

  it('per line: Unbilled, Partial, Billed', () => {
    expect(receiptLineBillingStatus(q(1000, 0))).toBe('Unbilled');
    expect(receiptLineBillingStatus(q(1000, 0, 1000))).toBe('Unbilled');
    expect(receiptLineBillingStatus(q(1000, 600))).toBe('Partial');
    expect(receiptLineBillingStatus(q(1000, 600, 400))).toBe('Billed');
    expect(receiptLineBillingStatus(q(1000, 1000))).toBe('Billed');
    expect(unbilledRemainder(q(1000, 600, 100)).toFixed(3)).toBe('300.000');
  });

  it('per STT from its lines', () => {
    expect(receiptBillingStatus([q(10, 0), q(5, 0)])).toBe('Unbilled');
    expect(receiptBillingStatus([q(10, 10), q(5, 0)])).toBe('Partial');
    expect(receiptBillingStatus([q(10, 4), q(5, 5)])).toBe('Partial');
    expect(receiptBillingStatus([q(10, 10), q(5, 5)])).toBe('Billed');
    // A line returned whole from the STT leaves nothing to bill there.
    expect(receiptBillingStatus([q(10, 10), q(5, 0, 5)])).toBe('Billed');
  });
});
