import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import {
  asMatchConflict,
  entryPageLimit,
  parseStatementDate,
  RECON_ENTRY_ALREADY_MATCHED,
  RECON_ENTRY_PAGE_DEFAULT,
  RECON_ENTRY_PAGE_MAX,
  RECON_STATEMENT_DATE_INVALID,
  reconciliationDifference,
  statementDayOf,
} from '../bankReconciliation';

const D = (v: string | number) => new Prisma.Decimal(v);

describe('reconciliationDifference', () => {
  it('is 0 when the statement equals the book after unmatched lines and outstanding entries', () => {
    // Book 200 jt; a 5 jt cheque not yet on the statement; a 15 rb bank fee not yet in the book.
    const diff = reconciliationDifference({
      statementBalance: D('194985000.00'),
      bookBalance: D('200000000.00'),
      unmatchedStatement: D('-15000.00'),
      outstandingBook: D('5000000.00'),
    });
    expect(diff.toFixed(2)).toBe('0.00');
  });

  it('reports the exact gap, signed statement minus book', () => {
    const diff = reconciliationDifference({
      statementBalance: D('201000000'), bookBalance: D('200000000'), unmatchedStatement: D(0), outstandingBook: D(0),
    });
    expect(diff.toFixed(2)).toBe('1000000.00');
  });

  it('keeps cents exact (no float drift)', () => {
    const diff = reconciliationDifference({
      statementBalance: D('0.30'), bookBalance: D('0.10'), unmatchedStatement: D('0.20'), outstandingBook: D(0),
    });
    expect(diff.isZero()).toBe(true);
  });
});

describe('parseStatementDate / statementDayOf', () => {
  it('keeps a plain day as UTC midnight, which is that day in WIB', () => {
    const d = parseStatementDate('2414-01-31');
    expect(d.toISOString()).toBe('2414-01-31T00:00:00.000Z');
    expect(statementDayOf(d)).toBe('2414-01-31');
  });

  it('reads an instant in its business day', () => {
    expect(statementDayOf(parseStatementDate('2414-01-31T23:30:00+07:00'))).toBe('2414-01-31');
  });

  it.each(['31-01-2414', '2414-02-30', 'kemarin'])('refuses %s with a code', (v) => {
    try {
      parseStatementDate(v);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(BusinessError);
      expect((e as BusinessError).code).toBe(RECON_STATEMENT_DATE_INVALID);
    }
  });
});

describe('entryPageLimit', () => {
  it.each([
    [undefined, RECON_ENTRY_PAGE_DEFAULT],
    ['', RECON_ENTRY_PAGE_DEFAULT],
    ['abc', RECON_ENTRY_PAGE_DEFAULT],
    ['0', RECON_ENTRY_PAGE_DEFAULT],
    ['50', 50],
    ['12.9', 12],
    ['99999', RECON_ENTRY_PAGE_MAX],
    [['30', '40'], 30],
  ])('%j -> %i', (input, expected) => {
    expect(entryPageLimit(input)).toBe(expected);
  });
});

describe('asMatchConflict', () => {
  it('turns the unique index violation into 409 RECON_ENTRY_ALREADY_MATCHED', () => {
    for (const err of [{ code: 'P2002' }, new Error('duplicate key value violates unique constraint "bank_reconciliation_items_matched_entry_key"')]) {
      const mapped = asMatchConflict(err);
      expect(mapped).toBeInstanceOf(BusinessError);
      expect((mapped as BusinessError).code).toBe(RECON_ENTRY_ALREADY_MATCHED);
      expect((mapped as BusinessError).status).toBe(409);
    }
  });

  it('passes any other error through', () => {
    const other = new Error('boom');
    expect(asMatchConflict(other)).toBe(other);
    const business = new BusinessError('x', 'Y');
    expect(asMatchConflict(business)).toBe(business);
  });
});
