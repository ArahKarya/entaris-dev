import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  allocateInvoiceAdjustments, allocateLargestRemainder, allocateToLargest, headerTax, postedInvoiceAdjustments, salesReturnValues,
  splitReturnCredit,
  type LineAdjustment,
} from '../salesInvoiceMath';

const fixed = (xs: Decimal[]) => xs.map((x) => x.toFixed(2));
const lineFixed = (l: LineAdjustment) => ({
  amount: l.amount.toFixed(2), adjustmentShare: l.adjustmentShare.toFixed(2), netAmount: l.netAmount.toFixed(2),
  taxAmount: l.taxAmount.toFixed(2), pphAmount: l.pphAmount.toFixed(2),
});

describe('allocateLargestRemainder', () => {
  it('truncates each share to the cent and gives the missing cents to the largest remainders', () => {
    expect(fixed(allocateLargestRemainder('0.10', [1, 1, 1]))).toEqual(['0.04', '0.03', '0.03']);
    // exact .015 / .015 / .02: one cent missing, the tie on remainder and weight goes to the first.
    expect(fixed(allocateLargestRemainder('0.05', [3, 3, 4]))).toEqual(['0.02', '0.01', '0.02']);
    // remainder .7 beats .3: the second line takes the cent.
    expect(fixed(allocateLargestRemainder('0.10', [3, 7]))).toEqual(['0.03', '0.07']);
    expect(fixed(allocateLargestRemainder('0.01', [3, 7]))).toEqual(['0.00', '0.01']);
  });

  it('adds up to the total exactly, also for a negative total', () => {
    const shares = allocateLargestRemainder('-100.00', [1, 1, 1]);
    expect(fixed(shares)).toEqual(['-33.34', '-33.33', '-33.33']);
    expect(shares.reduce((s, x) => s.plus(x), new Decimal(0)).toFixed(2)).toBe('-100.00');
  });

  it('gives zeros for a zero total and refuses a nonzero total over zero weights', () => {
    expect(fixed(allocateLargestRemainder(0, [0, 0]))).toEqual(['0.00', '0.00']);
    expect(() => allocateLargestRemainder('0.01', [0, 0])).toThrow(/zero weights/);
    expect(() => allocateLargestRemainder('1', [-1, 2])).toThrow(/negative weight/);
  });
});

describe('allocateToLargest', () => {
  it('rounds each share and puts the rest on the largest line (the first on a tie)', () => {
    expect(fixed(allocateToLargest(-100, [1000, 1000, 1000]))).toEqual(['-33.34', '-33.33', '-33.33']);
    expect(fixed(allocateToLargest(100, [1000, 3000, 2000]))).toEqual(['16.67', '50.00', '33.33']);
  });

  it('puts the whole total on the first line when no line has weight', () => {
    expect(fixed(allocateToLargest(50, [0, 0]))).toEqual(['50.00', '0.00']);
    expect(allocateToLargest(0, [])).toEqual([]);
    expect(() => allocateToLargest(1, [])).toThrow(/no lines/);
  });
});

describe('allocateInvoiceAdjustments (E4-R5)', () => {
  it('splits potongan 1 jt of a 10 jt invoice with PPN 11%: net 9 jt, PPN 1,1 jt from the gross amount', () => {
    const inv = allocateInvoiceAdjustments({
      lines: [{ amount: 6_000_000, taxPct: 11, pphPct: 0 }, { amount: 4_000_000, taxPct: 11, pphPct: 0 }],
      potongan: 1_000_000,
    });
    expect(inv.lines.map(lineFixed)).toEqual([
      { amount: '6000000.00', adjustmentShare: '-600000.00', netAmount: '5400000.00', taxAmount: '660000.00', pphAmount: '0.00' },
      { amount: '4000000.00', adjustmentShare: '-400000.00', netAmount: '3600000.00', taxAmount: '440000.00', pphAmount: '0.00' },
    ]);
    expect(inv.taxAmount.toFixed(2)).toBe('1100000.00');
    expect(inv.grandTotal.toFixed(2)).toBe('10100000.00');
  });

  it('mirrors PPh 2% per line and adds biaya lain; every line value adds up to its header', () => {
    const lines = [
      { amount: '1234.57', taxPct: 11, pphPct: 2 },
      { amount: '765.43', taxPct: 11, pphPct: 2 },
      { amount: '333.33', taxPct: 0, pphPct: 2 },
    ];
    const inv = allocateInvoiceAdjustments({ lines, potongan: '10.01', biayaLain: '25.00' });
    const total = (k: keyof LineAdjustment) => inv.lines.reduce((s, l) => s.plus(l[k]), new Decimal(0)).toFixed(2);
    expect(total('amount')).toBe(inv.subtotal.toFixed(2));
    expect(total('adjustmentShare')).toBe('14.99');
    expect(total('taxAmount')).toBe(headerTax(lines, 'taxPct').toFixed(2));
    expect(total('pphAmount')).toBe(headerTax(lines, 'pphPct').toFixed(2));
    expect(inv.lines[2]!.taxAmount.toFixed(2)).toBe('0.00');
    // The submit's formula: subtotal + PPN − PPh − potongan + biaya lain.
    expect(inv.grandTotal.toFixed(2)).toBe(
      new Decimal('2333.33').plus('220.00').minus('46.67').minus('10.01').plus('25.00').toFixed(2),
    );
  });

  it('rounds PPN once in the header: two lines of 0,005 each give 0,01, not 0,02', () => {
    const inv = allocateInvoiceAdjustments({
      lines: [{ amount: '0.05', taxPct: 10, pphPct: 0 }, { amount: '0.05', taxPct: 10, pphPct: 0 }],
    });
    expect(inv.taxAmount.toFixed(2)).toBe('0.01');
    expect(fixed(inv.lines.map((l) => l.taxAmount))).toEqual(['0.01', '0.00']);
  });
});

describe('postedInvoiceAdjustments', () => {
  const lines = [{ amount: 100_000_000, taxPct: 11, pphPct: 0 }];

  it('is the plain split when the lines add up to the grand total (potongan 5 jt -> DPP neto 95 jt)', () => {
    const posted = postedInvoiceAdjustments({ lines, potongan: 5_000_000, grandTotal: 106_000_000 });
    expect(posted?.lines[0]!.netAmount.toFixed(2)).toBe('95000000.00');
  });

  it('puts the drift of a pre-per-line-PPN invoice into the line adjustment, as its journal posted it', () => {
    const legacy = [{ amount: 600, taxPct: 0, pphPct: 0 }, { amount: 400, taxPct: 0, pphPct: 0 }];
    const posted = postedInvoiceAdjustments({ lines: legacy, headerTaxPct: 11, grandTotal: 1110 });
    expect(posted?.lines.map((l) => l.netAmount.toFixed(2))).toEqual(['666.00', '444.00']);
  });

  it('is null for any other mismatch', () => {
    expect(postedInvoiceAdjustments({ lines, grandTotal: 1 })).toBeNull();
  });
});

describe('salesReturnValues', () => {
  const line = {
    quantity: 3,
    amount: new Decimal(10_000_000), adjustmentShare: new Decimal(-1_000_000), netAmount: new Decimal(9_000_000),
    taxAmount: new Decimal(1_100_000), pphAmount: new Decimal(200_000),
  };
  const asPrior = (...vs: ReturnType<typeof salesReturnValues>[]) => ({
    quantity: vs.length,
    amount: vs.reduce((s, v) => s.plus(v.amount), new Decimal(0)),
    adjustmentShare: vs.reduce((s, v) => s.plus(v.adjustmentShare), new Decimal(0)),
    taxAmount: vs.reduce((s, v) => s.plus(v.taxAmount), new Decimal(0)),
    pphAmount: vs.reduce((s, v) => s.plus(v.pphAmount), new Decimal(0)),
  });

  it('takes the quantity share of each line value, the last return the rest', () => {
    const first = salesReturnValues(line, 1);
    expect(lineFixed(first)).toEqual({
      amount: '3333333.33', adjustmentShare: '-333333.33', netAmount: '3000000.00', taxAmount: '366666.67', pphAmount: '66666.67',
    });
    expect(first.isLast).toBe(false);
    const second = salesReturnValues(line, 1, asPrior(first));
    const last = salesReturnValues(line, 1, asPrior(first, second));
    expect(last.isLast).toBe(true);
    expect(lineFixed(last)).toEqual({
      amount: '3333333.34', adjustmentShare: '-333333.34', netAmount: '3000000.00', taxAmount: '366666.66', pphAmount: '66666.66',
    });
    const all = asPrior(first, second, last);
    expect([all.amount, all.adjustmentShare, all.taxAmount, all.pphAmount].map((x) => x.toFixed(2)))
      .toEqual(['10000000.00', '-1000000.00', '1100000.00', '200000.00']);
  });

  it('returns the whole line in one go: 9 jt + PPN 1,1 jt − PPh 0,2 jt', () => {
    const all = salesReturnValues(line, 3);
    expect(all.isLast).toBe(true);
    expect(all.total.toFixed(2)).toBe('9900000.00');
  });

  it('never takes past what earlier returns left, on either sign', () => {
    const prior = { quantity: 1, amount: 9_000_000, adjustmentShare: -950_000, taxAmount: 1_000_000, pphAmount: 190_000 };
    const v = salesReturnValues(line, 1, prior);
    expect(lineFixed(v)).toEqual({
      amount: '1000000.00', adjustmentShare: '-50000.00', netAmount: '950000.00', taxAmount: '100000.00', pphAmount: '10000.00',
    });
  });

  // A return posted before E4-R5 is backfilled with adjustment_share = pph_amount = 0 (migration
  // 20261201930000): the closing return finds the whole line potongan/PPh left.
  it('caps the closing return at 0 after a legacy return that took no potongan', () => {
    const tenUnits = {
      quantity: 10,
      amount: new Decimal(10_000_000), adjustmentShare: new Decimal(-2_000_000), netAmount: new Decimal(8_000_000),
      taxAmount: new Decimal(1_100_000), pphAmount: new Decimal(0),
    };
    const legacy = { quantity: 9, amount: 9_000_000, adjustmentShare: 0, taxAmount: 990_000, pphAmount: 0 };
    const v = salesReturnValues(tenUnits, 1, legacy);
    expect(v.isLast).toBe(true);
    expect(lineFixed(v)).toEqual({
      amount: '1000000.00', adjustmentShare: '-1000000.00', netAmount: '0.00', taxAmount: '110000.00', pphAmount: '0.00',
    });
    expect(v.total.toFixed(2)).toBe('110000.00');
    expect(v.residual.toFixed(2)).toBe('1000000.00');
  });

  it('caps the closing return at 0 after a legacy return that took no PPh', () => {
    const tenUnits = {
      quantity: 10,
      amount: new Decimal(1_000_000), adjustmentShare: new Decimal(0), netAmount: new Decimal(1_000_000),
      taxAmount: new Decimal(0), pphAmount: new Decimal(300_000),
    };
    const legacy = { quantity: 9, amount: 900_000, adjustmentShare: 0, taxAmount: 0, pphAmount: 0 };
    const v = salesReturnValues(tenUnits, 1, legacy);
    expect(lineFixed(v)).toEqual({
      amount: '100000.00', adjustmentShare: '0.00', netAmount: '100000.00', taxAmount: '0.00', pphAmount: '100000.00',
    });
    expect(v.total.toFixed(2)).toBe('0.00');
    expect(v.residual.toFixed(2)).toBe('200000.00');
  });

  it('leaves no residual when the returns of a line add up to it', () => {
    const first = salesReturnValues(line, 1);
    const rest = salesReturnValues(line, 2, asPrior(first));
    expect(first.residual.toFixed(2)).toBe('0.00');
    expect(rest.residual.toFixed(2)).toBe('0.00');
  });

  it('is zero for no quantity or a line without quantity', () => {
    expect(salesReturnValues(line, 0).total.toFixed(2)).toBe('0.00');
    expect(salesReturnValues({ ...line, quantity: 0 }, 1).total.toFixed(2)).toBe('0.00');
  });
});

describe('splitReturnCredit (owner decision #6)', () => {
  const split = (...args: Parameters<typeof splitReturnCredit>) => {
    const r = splitReturnCredit(...args);
    return { arReduce: r.arReduce.toFixed(2), credit: r.credit.toFixed(2), excess: r.excess.toFixed(2) };
  };

  it('takes AR down to the outstanding first', () => {
    expect(split(10_100_000, 10_100_000, 0)).toEqual({ arReduce: '10100000.00', credit: '0.00', excess: '0.00' });
    expect(split(3_000_000, 10_100_000, 0)).toEqual({ arReduce: '3000000.00', credit: '0.00', excess: '0.00' });
  });

  it('gives the rest as credit up to the money received', () => {
    expect(split(10_100_000, 4_100_000, 6_000_000)).toEqual({ arReduce: '4100000.00', credit: '6000000.00', excess: '0.00' });
    expect(split(5_000_000, 0, 10_100_000)).toEqual({ arReduce: '0.00', credit: '5000000.00', excess: '0.00' });
  });

  it('reports what neither covers as excess, counting credit earlier returns already gave', () => {
    expect(split(5_000_000, 1_000_000, 3_000_000)).toEqual({ arReduce: '1000000.00', credit: '3000000.00', excess: '1000000.00' });
    expect(split(5_000_000, 0, 6_000_000, 4_000_000)).toEqual({ arReduce: '0.00', credit: '2000000.00', excess: '3000000.00' });
    expect(split(5_000_000, -10, 0)).toEqual({ arReduce: '0.00', credit: '0.00', excess: '5000000.00' });
  });

  it('refuses a negative return total instead of reading it as 0', () => {
    expect(() => splitReturnCredit(-890_000, 9_100_000, 0)).toThrow(/negative return total/);
  });
});
