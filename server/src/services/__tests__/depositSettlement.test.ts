import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { depositRemaining } from '../depositSettlement';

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
