import { describe, it, expect, afterEach } from 'vitest';
import Decimal from 'decimal.js';
import {
  assertApplyDate,
  depositRemaining,
  DEPOSIT_APPLY_BEFORE_DEPOSIT,
  DEPOSIT_APPLY_BEFORE_INVOICE,
  DEPOSIT_APPLY_FUTURE_DATE,
} from '../depositSettlement';

describe('depositRemaining (plan step 8 §2.5, the one remaining-deposit rule)', () => {
  it('subtracts the active applications and the refunded amount', () => {
    const remaining = depositRemaining({
      amount: '10000000.00',
      refundedAmount: new Decimal('4000000'),
      applications: [{ appliedAmount: '1500000.00' }, { appliedAmount: new Decimal('500000.50') }],
    });
    expect(remaining.toFixed(2)).toBe('3999999.50');
  });

  it('reads a missing refund and no applications as zero', () => {
    expect(depositRemaining({ amount: 2_500_000, refundedAmount: null, applications: [] }).toFixed(2)).toBe('2500000.00');
  });

  it('keeps cents exact where floating point would drift', () => {
    const remaining = depositRemaining({
      amount: '0.30',
      refundedAmount: '0.10',
      applications: [{ appliedAmount: '0.10' }],
    });
    expect(remaining.toFixed(2)).toBe('0.10');
    expect(remaining.eq('0.1')).toBe(true);
  });
});

describe('assertApplyDate under a negative business offset (date-only values at UTC midnight)', () => {
  const previous = process.env.APP_UTC_OFFSET;
  afterEach(() => {
    if (previous === undefined) delete process.env.APP_UTC_OFFSET;
    else process.env.APP_UTC_OFFSET = previous;
  });

  const deposit = { paymentNumber: 'PAY-2321-0001', date: new Date('2321-02-01T00:00:00.000Z') };
  const invoice = { invoiceNumber: 'PI-2321-0001', date: new Date('2321-02-20T00:00:00.000Z') };

  const codeOf = (fn: () => void): string | undefined => {
    try {
      fn();
      return undefined;
    } catch (e) {
      return (e as { code?: string }).code;
    }
  };

  it('refuses the day before the invoice, read as its own calendar day', () => {
    process.env.APP_UTC_OFFSET = '-05:00';
    expect(codeOf(() => assertApplyDate('2321-02-19', deposit, invoice))).toBe(DEPOSIT_APPLY_BEFORE_INVOICE);
  });

  it('refuses the day before the deposit, read as its own calendar day', () => {
    process.env.APP_UTC_OFFSET = '-05:00';
    expect(codeOf(() => assertApplyDate('2321-01-31', deposit, { ...invoice, date: deposit.date }))).toBe(
      DEPOSIT_APPLY_BEFORE_DEPOSIT,
    );
  });

  it('lets the invoice day itself pass both floors', () => {
    process.env.APP_UTC_OFFSET = '-05:00';
    // 2321 is after today, so the not-after-today rule is the only one left to refuse it.
    expect(codeOf(() => assertApplyDate('2321-02-20', deposit, invoice))).toBe(DEPOSIT_APPLY_FUTURE_DATE);
  });
});
