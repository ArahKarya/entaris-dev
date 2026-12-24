import { describe, expect, it } from 'vitest';
import {
  amountCents,
  isStaleFigureRefusal,
  isZeroAmount,
  liveMatchCount,
  pickStatementLine,
  reconciliationErrorMessage,
} from './reconciliationMath';

const coded = (code: string, error?: string) => ({ response: { data: { code, ...(error ? { error } : {}) } } });

describe('amountCents', () => {
  it('reads Decimal strings and numbers in whole cents', () => {
    expect(amountCents('50000000')).toBe(5_000_000_000n);
    expect(amountCents('-1000000.40')).toBe(-100_000_040n);
    expect(amountCents(0.1 + 0.2)).toBe(30n);
    expect(amountCents('0.005')).toBe(1n);
    expect(amountCents('-0.005')).toBe(-1n);
  });

  it('answers null for blank or non-numeric values', () => {
    expect(amountCents(null)).toBeNull();
    expect(amountCents('')).toBeNull();
    expect(amountCents('1e3')).toBeNull();
    expect(amountCents(Number.NaN)).toBeNull();
  });
});

describe('isZeroAmount', () => {
  it('is true only at exactly 0.00', () => {
    expect(isZeroAmount('0')).toBe(true);
    expect(isZeroAmount('-0.00')).toBe(true);
    expect(isZeroAmount('0.40')).toBe(false);
    expect(isZeroAmount('1000000.00')).toBe(false);
    expect(isZeroAmount(null)).toBe(false);
  });
});

describe('pickStatementLine (decision #8: exact amount)', () => {
  const lines = [
    { id: 'fee', isMatched: false, statementAmount: '5000000' },
    { id: 'deposit', isMatched: false, statementAmount: '50000000.00' },
    { id: 'done', isMatched: true, statementAmount: '50000000' },
  ];

  it('takes the first unmatched line with the entry net (debit - credit), not the first unmatched line', () => {
    expect(pickStatementLine(lines, { debit: '50000000', credit: '0' })).toEqual({ line: lines[1] });
  });

  it('matches money out by its negative amount', () => {
    const out = [{ id: 'out', isMatched: false, statementAmount: '-2500000' }];
    expect(pickStatementLine(out, { debit: '0', credit: '2500000.00' })).toEqual({ line: out[0] });
  });

  it('refuses a 5 million line for a 50 million entry, and says when no line is open', () => {
    expect(pickStatementLine([lines[0]], { debit: '50000000', credit: '0' })).toEqual({ reason: 'noSameAmount' });
    expect(pickStatementLine([lines[2]], { debit: '50000000', credit: '0' })).toEqual({ reason: 'noUnmatched' });
  });
});

describe('liveMatchCount', () => {
  it('does not count a match to a voided entry', () => {
    expect(liveMatchCount([
      { id: 'a', isMatched: true, statementAmount: '1' },
      { id: 'b', isMatched: true, statementAmount: '1', matchedEntryCancelled: true },
      { id: 'c', isMatched: false, statementAmount: '1' },
    ])).toBe(1);
  });
});

describe('coded refusals', () => {
  it('reloads the figures when the entry or the line was changed elsewhere, or complete is unbalanced', () => {
    expect(isStaleFigureRefusal(coded('RECON_ENTRY_ALREADY_MATCHED'))).toBe(true);
    expect(isStaleFigureRefusal(coded('RECON_NOT_BALANCED'))).toBe(true);
    expect(isStaleFigureRefusal(coded('RECON_ITEM_MATCHED'))).toBe(true);
    expect(isStaleFigureRefusal(coded('RECON_ITEM_NOT_FOUND'))).toBe(true);
    expect(isStaleFigureRefusal(coded('RECON_AMOUNT_MISMATCH'))).toBe(false);
    expect(isStaleFigureRefusal(new Error('network'))).toBe(false);
  });

  it('shows the server message, else the text of its code, else the fallback', () => {
    expect(reconciliationErrorMessage(coded('RECON_NOT_BALANCED', 'selisih 1000000.00'), 'x')).toBe('selisih 1000000.00');
    expect(reconciliationErrorMessage(coded('RECON_NOT_BALANCED'), 'x')).toMatch(/0[,.]00/);
    expect(reconciliationErrorMessage(coded('SOMETHING_ELSE'), 'fallback')).toBe('fallback');
  });
});
