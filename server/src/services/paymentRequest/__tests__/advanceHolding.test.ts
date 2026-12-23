import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { RoleTrailStep } from '../../ledger/roleAccountTrail';
import { advanceHeldOn, advanceMoves, formerAdvanceAccounts, sameHolding, type AdvanceHolding } from '../advanceHolding';

const step = (fromAccountId: string, toAccountId: string, day: string): RoleTrailStep => ({
  fromAccountId, toAccountId, day, createdAt: new Date(`${day}T03:00:00.000Z`),
});
/** Paid on 20 Dec to account A. */
const holding = (...steps: RoleTrailStep[]): AdvanceHolding => ({
  paid: { accountId: 'A', postedAt: new Date('2026-12-20T03:00:00.000Z') }, trail: { role: 'EMPLOYEE_ADVANCE', steps },
});
const credit = (day: string, amount: number) => ({ day, amount: new Decimal(amount) });
const moved = (h: AdvanceHolding, ...credits: Array<ReturnType<typeof credit>>) =>
  advanceMoves(h, credits).map((m) => [m.day, m.fromAccountId, m.toAccountId, m.amount.toNumber()]);

const twice = holding(step('A', 'B', '2027-01-05'), step('B', 'C', '2027-01-07'));

describe('advance holding', () => {
  it('names the account per day and the accounts the advance has left', () => {
    expect(['2026-12-31', '2027-01-05', '2027-01-06', '2027-01-07'].map((day) => advanceHeldOn(twice, day))).toEqual(['A', 'B', 'B', 'C']);
    expect(advanceHeldOn(twice)).toBe('C');
    expect(formerAdvanceAccounts(twice)).toEqual(['A', 'B']);
    expect(formerAdvanceAccounts(holding(step('A', 'B', '2027-01-05'), step('B', 'A', '2027-01-07')))).toEqual(['B']);
  });

  it('sees a reclass added or taken back in between', () => {
    expect(sameHolding(twice, twice)).toBe(true);
    expect(sameHolding(twice, holding(step('A', 'B', '2027-01-05')))).toBe(false);
    expect(sameHolding(null, holding())).toBe(false);
  });
});

describe('advanceMoves', () => {
  it('gives back on every reclass day what was credited before it, not what was credited on or after it', () => {
    expect(moved(twice, credit('2026-12-31', 3), credit('2027-01-05', 1), credit('2027-01-10', 1))).toEqual([
      ['2027-01-05', 'A', 'B', 3], ['2027-01-07', 'B', 'C', 4],
    ]);
  });

  it('is empty without a reclass or when everything is credited after it', () => {
    expect(moved(holding(), credit('2026-12-31', 5))).toEqual([]);
    expect(moved(twice, credit('2027-01-07', 5))).toEqual([]);
  });

  it('joins the reclasses of one day, and drops a move that ends where it began', () => {
    expect(moved(holding(step('A', 'B', '2027-01-05'), step('B', 'C', '2027-01-05')), credit('2026-12-31', 5))).toEqual([['2027-01-05', 'A', 'C', 5]]);
    expect(moved(holding(step('A', 'B', '2027-01-05'), step('B', 'A', '2027-01-05')), credit('2026-12-31', 5))).toEqual([]);
  });
});
