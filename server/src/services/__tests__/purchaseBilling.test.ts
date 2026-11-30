import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  PI_DUPLICATE_RECEIPT_LINE, PI_RECEIPT_LINE_BILLED, PI_RECEIPT_QTY_TOO_SMALL_MESSAGE, assertNoRepeatedReceiptLine, planReceiptBilling, receiptBillingStatus,
  receiptLineAccrual, receiptLineBillingStatus, receiptLineBillingView, receiptLineQtyRoundsToZero, repeatedReceiptLineIds, unbilledRemainder, type ReceiptBillingInput,
} from '../purchaseBilling';
import { CreatePurchaseInvoiceSchema } from '../../utils/schemas';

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
    // Fully returned from the STT before billing: nothing left to bill, so closed (not billable).
    expect(receiptLineBillingStatus(q(1000, 0, 1000))).toBe('Billed');
    expect(receiptLineBillingStatus(q(1000, 0, 400))).toBe('Unbilled');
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
    // Every line returned whole from the STT, nothing invoiced: closed, so it leaves /pending.
    expect(receiptBillingStatus([q(10, 0, 10), q(5, 0, 5)])).toBe('Billed');
    expect(receiptBillingStatus([q(10, 0, 10), q(5, 0)])).toBe('Unbilled');
  });
});

describe('one invoice line per STT line within an invoice (E5-R12)', () => {
  const GRI = '6f1c1d3e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
  const OTHER = '7a2d2e4f-2b3c-4d5e-9f0a-1b2c3d4e5f60';

  it('names the STT lines linked by more than one line; service lines and distinct links pass', () => {
    expect(repeatedReceiptLineIds([{ goodsReceiptItemId: GRI }, { goodsReceiptItemId: OTHER }, { goodsReceiptItemId: null }, {}])).toEqual([]);
    expect(repeatedReceiptLineIds([{ goodsReceiptItemId: GRI }, { goodsReceiptItemId: OTHER }, { goodsReceiptItemId: GRI }])).toEqual([GRI]);
    expect(() => assertNoRepeatedReceiptLine([{ goodsReceiptItemId: GRI }, { goodsReceiptItemId: GRI }]))
      .toThrow(expect.objectContaining({ code: PI_DUPLICATE_RECEIPT_LINE, status: 400 }));
    expect(() => assertNoRepeatedReceiptLine([{ goodsReceiptItemId: GRI }, { goodsReceiptItemId: OTHER }])).not.toThrow();
  });

  it('CreatePurchaseInvoiceSchema refuses an STT-linked quantity that rounds to 0.000; 0.0005 and unlinked lines pass', () => {
    const body = (line: Record<string, unknown>) => ({ date: '2137-02-03', partyId: 'sup-1', items: [{ itemName: 'Gabah', rate: 5000, ...line }] });
    const tiny = CreatePurchaseInvoiceSchema.safeParse(body({ quantity: 0.0004, goodsReceiptItemId: GRI }));
    expect(tiny.success).toBe(false);
    expect(tiny.error?.issues.map((i) => [i.path.join('.'), i.message])).toEqual([['items.0.quantity', PI_RECEIPT_QTY_TOO_SMALL_MESSAGE]]);
    expect(CreatePurchaseInvoiceSchema.safeParse(body({ quantity: 500, timbanganDiterima: 0.0004, goodsReceiptItemId: GRI })).success).toBe(false);
    expect(CreatePurchaseInvoiceSchema.safeParse(body({ quantity: 0.0005, goodsReceiptItemId: GRI })).success).toBe(true);
    expect(CreatePurchaseInvoiceSchema.safeParse(body({ quantity: 0.0004, accountId: GRI })).success).toBe(true);
    expect(receiptLineQtyRoundsToZero({ goodsReceiptItemId: GRI, quantity: 0.0004, timbanganDiterima: 2 })).toBe(false);
  });

  it('CreatePurchaseInvoiceSchema refuses two lines on one STT line', () => {
    const line = { itemName: 'Gabah', quantity: 500, rate: 5000, goodsReceiptItemId: GRI };
    const body = { date: '2204-03-10', partyId: 'sup-1', items: [line, line] };
    const result = CreatePurchaseInvoiceSchema.safeParse(body);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual(['items.0.goodsReceiptItemId', 'items.1.goodsReceiptItemId']);
    expect(CreatePurchaseInvoiceSchema.safeParse({ ...body, items: [line, { ...line, goodsReceiptItemId: OTHER }] }).success).toBe(true);
  });
});

describe('receiptLineBillingView: what the read paths show (E5-R12, PR-7.9c)', () => {
  it('STT 1.000 billed 600 has 400 left and is Partial', () => {
    const view = receiptLineBillingView({ quantity: '1000.000', qtyInvoiced: '600.000', qtyReturnedUnbilled: '0.000' });
    expect([view.unbilledQty.toString(), view.billingStatus]).toEqual(['400', 'Partial']);
  });

  it('takes a return straight from the STT off the remainder', () => {
    const view = receiptLineBillingView({ quantity: 1000, qtyInvoiced: 0, qtyReturnedUnbilled: 100 });
    expect([view.unbilledQty.toString(), view.billingStatus]).toEqual(['900', 'Unbilled']);
  });

  it('never shows a remainder below 0', () => {
    const view = receiptLineBillingView({ quantity: 1000, qtyInvoiced: 1000, qtyReturnedUnbilled: 100 });
    expect([view.unbilledQty.toString(), view.billingStatus]).toEqual(['0', 'Billed']);
  });
});
