import { describe, it, expect, vi } from 'vitest';
import { getTool } from '../../ai/registry';
import { missingRequired } from '../execute';

// execute.ts signs loopback tokens, so it needs a secret at import time (vi.hoisted runs first).
vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
});

// vdep_apply is dated (plan step 8 PR-8.D1a). Through AIRA the date is required, so the approval card
// shows the date that will be journaled and a queued call never moves to the day it is approved.
describe('vdep_apply arguments (AIRA)', () => {
  const tool = getTool('vdep_apply');

  it('refuses a call without a date before it is queued', () => {
    expect(tool).toBeDefined();
    const args = { depositPaymentId: 'd', purchaseInvoiceId: 'i', amount: 5_000_000 };
    expect(missingRequired(tool!, args)).toEqual(['date']);
    expect(missingRequired(tool!, { ...args, date: '2321-02-20' })).toEqual([]);
  });

  it('fills every confirm placeholder from a required argument', () => {
    const placeholders = [...(tool!.confirm_template ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    expect(placeholders).toContain('date');
    const optional = placeholders.filter((name) => !tool!.params?.some((p) => p.name === name && p.required));
    expect(optional).toEqual([]);
  });
});
