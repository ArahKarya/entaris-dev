// The pure half of the repair impact (plan step 11 §2.3): signs per role, a void as swapped lines, what
// a manual party adjustment moves, and when a plan row makes a side worse.
import { describe, expect, it, vi } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import type { RegisterAccountRole } from '../../ledger/registerRoles';
import type { RepairPartyRole } from '../repairParties';
import { partyImpactOf, registerImpactOf, worsens, type ImpactRow, type PartyBaseline, type RegisterBaseline } from '../repairImpact';

const D = (v: Decimal.Value) => new Decimal(v);
const shown = (rows: ImpactRow[]) => rows.map((r) => `${r.scope} ${r.role} ${r.label}: ${r.before} -> ${r.after}`);

const parties: PartyBaseline = {
  roles: new Map<string, RepairPartyRole>([['ar', 'AR'], ['ap', 'AP'], ['cdep', 'CUSTOMER_DEPOSIT'], ['vdep', 'VENDOR_DEPOSIT'], ['accr', 'ACCRUED_PAYABLE']]),
  differences: new Map([['AR|p1', D(-20)], ['AR|none', D(5)]]),
  names: new Map([['p1', 'PT Satu']]),
};

describe('partyImpactOf', () => {
  it('adds the ledger lines on the normal side of each role and leaves other accounts out', () => {
    const lines = [
      { accountId: 'ar', partyId: 'p1', debit: 20 }, { accountId: 'ap', partyId: 'p1', debit: 3 },
      { accountId: 'cdep', partyId: 'p1', credit: 4 }, { accountId: 'vdep', partyId: 'p1', credit: 6 },
      { accountId: 'accr', partyId: 'p1', credit: 2 }, { accountId: 'ar', credit: 5 }, { accountId: 'cash', debit: 99 },
    ];
    expect(shown(partyImpactOf(parties, { lines }))).toEqual([
      'party AR PT Satu: -20 -> 0', 'party AP PT Satu: 0 -> -3', 'party CUSTOMER_DEPOSIT PT Satu: 0 -> 4',
      'party VENDOR_DEPOSIT PT Satu: 0 -> -6', 'party ACCRUED_PAYABLE PT Satu: 0 -> 2', 'party AR (tanpa pihak): 5 -> 0',
    ]);
  });

  it('a manual adjustment moves both sides of AR and AP, not of a deposit nor of rows without a party', () => {
    const lines = [{ accountId: 'ar', partyId: 'p1', debit: 7 }, { accountId: 'cdep', partyId: 'p1', credit: 7 }, { accountId: 'ar', credit: 5 }];
    expect(shown(partyImpactOf(parties, { lines, partyAdjust: true }))).toEqual([
      'party AR PT Satu: -20 -> -20', 'party CUSTOMER_DEPOSIT PT Satu: 0 -> 7', 'party AR (tanpa pihak): 5 -> 0',
    ]);
  });

  it('a document that owes more takes the difference down', () => {
    expect(shown(partyImpactOf(parties, { lines: [], documents: [{ role: 'AR', partyId: 'p1', delta: -20 }] }))).toEqual(['party AR PT Satu: -20 -> 0']);
  });
});

describe('registerImpactOf', () => {
  const registers: RegisterBaseline = {
    roles: new Map<string, readonly RegisterAccountRole[]>([
      ['both', ['FIXED_ASSET', 'ACCUM_DEPRECIATION']], ['shared', ['PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE']], ['owed', ['EMPLOYEE_REIMBURSE_PAYABLE']],
    ]),
    accounts: new Map(['both', 'shared', 'owed'].map((id) => [id, { label: id, rootType: 'ASSET' }])),
    differences: new Map([['FIXED_ASSET|both', D(10)], ['EMPLOYEE_ADVANCE|shared', D(-1)]]),
  };

  it('one row per register on the account, the reimbursement payable signed credit - debit', () => {
    const lines = [{ accountId: 'both', credit: 10 }, { accountId: 'shared', debit: 2 }, { accountId: 'owed', credit: 4 }, { accountId: 'cash', debit: 12 }];
    const change = { lines, registers: [{ role: 'EMPLOYEE_ADVANCE' as const, accountId: 'shared', delta: 1 }] };
    expect(shown(registerImpactOf(registers, change))).toEqual([
      'register FIXED_ASSET both: 10 -> 0', 'register PROJECT_GUARANTEE shared: 0 -> 2', 'register EMPLOYEE_ADVANCE shared: -1 -> 0',
      'register EMPLOYEE_REIMBURSE_PAYABLE owed: 0 -> 4',
    ]);
  });
});

describe('worsens', () => {
  const row = (before: number, after: number): ImpactRow => ({ scope: 'party', role: 'AR', key: 'p', label: 'p', before: D(before), after: D(after) });
  it.each([[-20, 0, false], [10, -10, false], [0, 0.01, false], [0, 0.02, true], [-5, -6, true], [5, -6, true]])('%d -> %d: %s', (before, after, worse) => {
    expect(worsens([row(3, 0), row(before, after)])).toBe(worse);
  });
  it('nothing touched is not worse', () => expect(worsens([])).toBe(false));
});
