import { describe, it, expect } from 'vitest';
import { CreateApprovalRuleSchema, UpdateApprovalRuleSchema } from '../approvalRuleSchemas';

const base = { documentType: 'PurchaseOrder', requiredRole: 'Admin' };

describe('approval rule minAmount', () => {
  it.each([
    [50_000_000, 50_000_000],
    ['50000000', 50_000_000],
    [' 1500.5 ', 1500.5],
    [0, 0],
    ['0', 0],
    [1500.25, 1500.25],
  ])('accepts %j as %d', (minAmount, expected) => {
    const parsed = CreateApprovalRuleSchema.safeParse({ ...base, minAmount });
    expect(parsed.success && parsed.data.minAmount).toBe(expected);
  });

  // Coercion used to turn these into 0, which sends every request of the type to the rule's role.
  it.each(['', '   ', null, false, true, [], 'abc', '1e3', Number.NaN, Number.POSITIVE_INFINITY])('refuses %j', (minAmount) => {
    const parsed = CreateApprovalRuleSchema.safeParse({ ...base, minAmount });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.message).toBe('Nilai minimum harus berupa angka.');
  });

  it('refuses a missing minimum on create', () => {
    expect(CreateApprovalRuleSchema.safeParse(base).success).toBe(false);
  });

  it('refuses negatives and more than 2 decimals', () => {
    const neg = CreateApprovalRuleSchema.safeParse({ ...base, minAmount: '-1' });
    expect(!neg.success && neg.error.issues[0]?.message).toBe('Nilai minimum tidak boleh negatif.');
    const dec = CreateApprovalRuleSchema.safeParse({ ...base, minAmount: 10.005 });
    expect(!dec.success && dec.error.issues[0]?.message).toBe('Nilai minimum paling banyak 2 angka desimal.');
  });

  it('update: an absent minimum leaves it as is, a blank or null one is refused', () => {
    expect(UpdateApprovalRuleSchema.safeParse({ isActive: false })).toMatchObject({ success: true, data: { isActive: false } });
    expect(UpdateApprovalRuleSchema.safeParse({ isActive: false }).data).not.toHaveProperty('minAmount');
    expect(UpdateApprovalRuleSchema.safeParse({ minAmount: '' }).success).toBe(false);
    expect(UpdateApprovalRuleSchema.safeParse({ minAmount: null }).success).toBe(false);
  });
});
