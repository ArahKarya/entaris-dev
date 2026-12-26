import { describe, it, expect, vi } from 'vitest';
import { getTool } from '../../ai/registry';
import { missingRequired } from '../execute';
import { composeTitle } from '../requestTitle';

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
    const confirm = composeTitle(tool!.confirm_template!, { id: 'UJ-1', returnAmount: '0', forfeitAmount: '0', roundRemainder: 'true' }, 'id');
    expect(confirm).toContain('(bulatkan sisa sampai Rp 1: ya)');
    expect(confirm).not.toMatch(/\{\w+\}/);
  });
});

// registerOnly names a guarantee already in the ledger without a journal (PR-10.J2): the approval
// sentence must say which of the two it is.
describe('pg_create arguments (AIRA)', () => {
  const tool = getTool('pg_create');
  const args = {
    date: '2462-02-20', partyId: 'P-1', guaranteeType: 'Penawaran', projectName: 'Gudang', amount: 200_000_000, accountId: '', registerOnly: true,
  };

  it('asks for registerOnly on every call and takes an empty accountId', () => {
    expect(missingRequired(tool!, { ...args, registerOnly: undefined })).toEqual(['registerOnly']);
    expect(missingRequired(tool!, args)).toEqual([]);
  });

  it('states registerOnly in the approval sentence and leaves no placeholder', () => {
    const confirm = composeTitle(tool!.confirm_template!, { amount: '200000000', date: args.date, registerOnly: 'true' }, 'id');
    expect(confirm).toContain('(hanya didaftarkan tanpa jurnal: ya)');
    expect(confirm).not.toMatch(/\{\w+\}/);
  });
});
