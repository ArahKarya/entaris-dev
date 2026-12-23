import { describe, it, expect, vi } from 'vitest';
import { getTool } from '../../ai/registry';
import { missingRequired } from '../execute';
import { renderConfirm } from '../queue';

// execute.ts signs loopback tokens, so it needs a secret at import time (vi.hoisted runs first).
vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
});

// pg_settle can write off a remainder (plan step 10 PR-10.J1). The approval sentence must say so, so
// AIRA always sends both amounts and roundRemainder.
describe('pg_settle arguments (AIRA)', () => {
  const tool = getTool('pg_settle');
  const args = { id: 'UJ-1', date: '2461-02-20', returnAmount: 0, forfeitAmount: 0, roundRemainder: false };

  it('refuses a call without the amounts or roundRemainder; 0 and false count as sent', () => {
    expect(tool).toBeDefined();
    expect(missingRequired(tool!, { id: 'UJ-1', date: '2461-02-20', roundRemainder: true })).toEqual(['returnAmount', 'forfeitAmount']);
    expect(missingRequired(tool!, { ...args, roundRemainder: undefined })).toEqual(['roundRemainder']);
    expect(missingRequired(tool!, args)).toEqual([]);
  });

  it('states the rounding in the approval sentence and leaves no placeholder', () => {
    const confirm = renderConfirm(tool!.confirm_template, { ...args, roundRemainder: true });
    expect(confirm).toContain('ke akun Pembulatan dan tutup jaminan: true');
    expect(confirm).not.toMatch(/\{\w+\}/);
  });
});
