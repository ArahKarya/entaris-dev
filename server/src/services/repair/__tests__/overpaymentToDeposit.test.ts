import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { overpaymentRepairKey } from '../../paymentCancel';
import {
  movableBudget, ownCause, partyBudget, partyCause, partyHeadroom, shareBudget, usedUp, type PartyFigures, type PaymentStanding,
} from '../overpaymentBudget';
import { paymentKey } from '../overpaymentToDeposit';

const dec = (v: number) => new Decimal(v);

/** 10 paid on 8: the journal took 10 off the receivable, 2 of them without a row. */
const payment: PaymentStanding = { submitted: true, rest: dec(2), repaired: false, unsourcedRefund: false, toSettle: dec(10), settled: dec(10) };
const party: PartyFigures = { rests: dec(2), opening: dec(0), untraced: dec(0), partyless: dec(0), partylessGross: dec(0), credit: dec(2), gap: dec(2), moved: dec(0) };

describe('ownCause', () => {
  it('a payment whose rest its journal posted counts', () => {
    expect(ownCause(payment)).toBeNull();
    // Another journal line of the party on the receivable does no harm.
    expect(ownCause({ ...payment, settled: dec(12) })).toBeNull();
  });

  it.each<[string, Partial<PaymentStanding>]>([
    ['not-submitted', { submitted: false }],
    ['refunded', { rest: dec(0.01) }],
    ['refunded', { rest: dec(-3), repaired: true }],
    ['left-by-decision', { rest: dec(0), left: true }],
    ['repaired-before', { repaired: true }],
    ['journal-missing', { settled: null }],
    ['journal-differs', { settled: dec(8) }],
    ['refund-unsourced', { unsourcedRefund: true }],
  ])('%s: %o stays out', (cause, change) => {
    expect(ownCause({ ...payment, ...change })).toBe(cause);
  });
});

describe('partyBudget', () => {
  it.each<[string, number, Partial<PartyFigures>]>([
    ['the rests', 2, { credit: dec(9), gap: dec(9) }],
    ['the credit in the ledger', 1.5, { credit: dec(1.5) }],
    ['the gap to the documents', 0.5, { gap: dec(0.5) }],
    ['what journals moved already', 0.25, { moved: dec(1.75), credit: dec(9), gap: dec(9) }],
    ['nothing below zero', 0, { gap: dec(-4) }],
  ])('is held down by %s: %d', (_what, budget, change) => {
    expect(partyBudget({ ...party, ...change }).toNumber()).toBe(budget);
  });
});

describe('partyHeadroom', () => {
  it('a share comes off all three figures alike, so what is left for the others does not depend on the order', () => {
    // Rests of 2 (older) and 3, Rp 1 used up by hand: 2 each. The younger one goes first and keeps a rest of 1.
    const before = { ...party, rests: dec(5), moved: dec(1), credit: dec(4), gap: dec(5) };
    expect(shareBudget([dec(2), dec(3)], partyBudget(before)).map(Number)).toEqual([2, 2]);
    const after = { ...before, rests: dec(2 + 1), credit: dec(2), gap: dec(3) };
    expect(shareBudget([dec(2)], partyBudget(after)).map(Number)).toEqual([2]);
    expect(partyHeadroom({ ...after, rests: dec(1), credit: dec(0), gap: dec(1) }).toNumber()).toBe(0);
  });

  it('is below zero once more was moved than the party had', () => {
    expect(partyHeadroom({ ...party, moved: dec(3) }).toNumber()).toBe(-1);
    expect(partyBudget({ ...party, moved: dec(3) }).toNumber()).toBe(0);
  });
});

describe('open invoices of the party', () => {
  const owing = { ...party, credit: dec(-3) };

  it('take the credit, so the rest can go to one of them but not to a deposit by the run', () => {
    expect(partyBudget(owing).toNumber()).toBe(0);
    expect(movableBudget(owing).toNumber()).toBe(2);
    expect(partyCause(owing, dec(0), dec(2))).toBe('open-invoices');
  });

  it('leave nothing to move without money in the ledger, or beside a balance nobody owns', () => {
    expect(movableBudget({ ...owing, gap: dec(0) }).toNumber()).toBe(0);
    expect(movableBudget({ ...owing, moved: dec(5) }).toNumber()).toBe(0);
    expect(partyCause(owing, dec(0), dec(0))).toBe('no-party-credit');
    expect(partyCause({ ...owing, partylessGross: dec(1) }, dec(0), dec(2))).toBe('no-party-credit');
  });
});

describe('usedUp', () => {
  const of = (taken: number, unbooked: number, raised = 0, deposit = 0) => {
    const { untraced, moved } = usedUp({ taken: dec(taken), unbooked: dec(unbooked) }, dec(raised), dec(deposit));
    return [untraced.toNumber(), moved.toNumber()];
  };

  it.each<[string, number[], number[]]>([
    ['nothing', [0, 0], [0, 0]],
    ['journals by hand', [0, 0, 2], [0, 2]],
    ['a deposit without a document, seen from both sides once', [0, 0, 2, 2], [0, 2]],
    ['an opening the ledger holds', [5, 0], [0, 5]],
    ['an opening the ledger does not hold', [5, 5], [5, 5]],
    ['an opening the ledger holds in part', [5, 2], [2, 5]],
    ['a journal by hand does not stand for the opening: it may be a refund', [2, 2, 2], [2, 4]],
    ['an opening and a correction beside it', [5, 0, 2], [0, 7]],
  ])('%s', (_what, args, expected) => {
    expect(of(...(args as [number, number]))).toEqual(expected);
  });
});

describe('shareBudget', () => {
  const share = (rests: number[], budget: number) => shareBudget(rests.map(dec), dec(budget)).map(Number);

  it('the oldest payment first, and never more than the budget', () => {
    expect(share([2, 3], 4)).toEqual([2, 2]);
    expect(share([2, 3], 5)).toEqual([2, 3]);
    expect(share([2, 3], 1)).toEqual([1, 0]);
    expect(share([2, 3, 5], 4)).toEqual([2, 2, 0]);
    expect(share([2, 3], 0)).toEqual([0, 0]);
  });

  it('a share stays the same once another payment took its own, whichever came first', () => {
    // Of 2, 3 and 5 with a budget of 4, the second one (2 of its 3) was repaired and left the plan.
    expect(share([2, 5], 4 - 2)).toEqual([2, 0]);
    expect(share([3, 5], 4 - 2)).toEqual([2, 0]);
  });
});

describe('partyCause', () => {
  it('a payment with a share is overpaid, also when the share is below its rest', () => {
    expect(partyCause(party, dec(2))).toBe('overpaid');
    expect(partyCause(party, dec(0.5))).toBe('overpaid');
  });

  it.each<[string, Partial<PartyFigures>, number]>([
    ['opening-unused', { opening: dec(1) }, 2],
    ['opening-untraced', { untraced: dec(1), moved: dec(1) }, 1],
    ['partyless-balance', { partyless: dec(1) }, 2],
    ['corrected-before', { moved: dec(2) }, 0],
    ['no-party-credit', { credit: dec(-5) }, 0],
    ['subledger-agrees', { gap: dec(0) }, 0],
    ['budget-spent', { partylessGross: dec(1) }, 0],
    ['partyless-offset', { partylessGross: dec(1) }, 2],
  ])('%s: %o', (cause, change, share) => {
    expect(partyCause({ ...party, ...change }, dec(share))).toBe(cause);
  });
});

it('the decision key and the journal key name the payment', () => {
  expect(paymentKey('abc')).toBe('PAY-abc');
  expect(overpaymentRepairKey('abc')).toBe('REPAIR:e11-overpayment-to-deposit:overpay:abc');
});
