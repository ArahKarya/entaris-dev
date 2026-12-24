import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { judgeReturnCredit, returnKey, splitExcess, type ReturnCreditJudgement } from '../returnCreditExcess';

const dec = (v: number) => new Decimal(v);

/** Credit 10 on an invoice that received 4: 6 too much, and 6 still owed. */
const sound: ReturnCreditJudgement = {
  invoiceStatus: 'PartiallyPaid', creditActive: true, depositCredited: dec(10), creditCreated: dec(10), creditLeft: dec(10), excess: dec(6),
  invoiceOpen: dec(6), adjustment: dec(0), depositBalance: dec(10), depositLower: false, worse: false,
};

describe('judgeReturnCredit', () => {
  it('a credit and an invoice with room for the excess are repaired, to the last rupiah', () => {
    expect(judgeReturnCredit(sound)).toBe('credit-above-received');
    expect(judgeReturnCredit({ ...sound, creditLeft: dec(6), depositBalance: dec(6) })).toBe('credit-above-received');
  });

  it('a manual journal that raised the receivable does not stop the repair', () => {
    expect(judgeReturnCredit({ ...sound, adjustment: dec(3) })).toBe('credit-above-received');
  });

  it.each<[string, Partial<ReturnCreditJudgement>]>([
    ['invoice-cancelled', { invoiceStatus: 'Cancelled' }],
    ['invoice-cancelled', { invoiceStatus: 'Draft' }],
    ['credit-gone', { creditActive: false }],
    ['journal-missing', { depositCredited: null }],
    ['deposit-not-credited', { depositCredited: dec(0) }],
    ['deposit-not-credited', { depositCredited: dec(9.99) }],
    ['credit-used', { creditLeft: dec(5.99) }],
    ['invoice-settled', { invoiceOpen: dec(5.99) }],
    ['invoice-settled', { invoiceStatus: 'Paid', invoiceOpen: dec(0) }],
    ['invoice-status-drift', { invoiceStatus: 'Paid' }],
    ['receivable-adjusted', { adjustment: dec(-0.01) }],
    ['deposit-balance-short', { depositBalance: dec(5.99) }],
    ['deposit-lower', { depositLower: true }],
    // The invoice owes far more than the excess, so its open amount says nothing.
    ['deposit-lower', { depositLower: true, invoiceOpen: dec(100), adjustment: dec(-6), depositBalance: dec(50) }],
    ['party-worse', { worse: true }],
  ])('%s: %o is left to a person', (cause, change) => {
    expect(judgeReturnCredit({ ...sound, ...change })).toBe(cause);
  });
});

describe('splitExcess', () => {
  const split = (returns: [credit: number, appliedBack: number, live?: boolean][], received: number) =>
    splitExcess(returns.map(([credit, appliedBack, live = true]) => ({ credit: dec(credit), appliedBack: dec(appliedBack), live })), dec(received)).map(Number);

  it('the money received covers the older credits first', () => {
    expect(split([[10, 0]], 4)).toEqual([6]);
    expect(split([[3, 0], [5, 0]], 4)).toEqual([0, 4]);
    expect(split([[5, 0], [3, 0]], 4)).toEqual([1, 3]);
    expect(split([[5, 0], [3, 0]], 0)).toEqual([5, 3]);
  });

  it('nothing is in excess when the money covers all of it', () => {
    expect(split([[3, 0], [1, 0]], 4)).toEqual([0, 0]);
  });

  it('a credit that is gone takes no money from a live one, however old it is', () => {
    expect(split([[5, 0, false], [3, 0]], 4)).toEqual([4, 0]);
    expect(split([[3, 0, false], [5, 0]], 4)).toEqual([3, 1]);
    expect(split([[3, 0, false], [5, 1]], 4)).toEqual([3, 0]);
  });

  it('the share of a return stays the same once the other one is applied back', () => {
    expect(split([[5, 0], [3, 3]], 4)).toEqual([1, 0]);
    expect(split([[5, 1], [3, 0]], 4)).toEqual([0, 3]);
  });
});

it('the decision key names the return, without a colon', () => {
  expect(returnKey('abc')).toBe('RN-abc');
});
