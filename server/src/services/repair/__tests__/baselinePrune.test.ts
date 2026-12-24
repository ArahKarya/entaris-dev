import { describe, expect, it } from 'vitest';
import { Prisma, type FiscalYear } from '@prisma/client';
import { isPrune } from '../../../scripts/repair/e1-close-baseline';
import { overOpenYears, yearIdOf, type NotMeasured } from '../baselineAmounts';
import { pruneOutcome, shareOut } from '../baselinePrune';

const D = (v: number) => new Prisma.Decimal(v);
/** Baseline rows of one item, newest first. */
const rows = (...amounts: number[]) =>
  amounts.map((a, i) => ({ itemKey: `Account:${i}`, fiscalYearId: null, amount: D(a), capturedAt: new Date(Date.UTC(2517, 0, 9 - i)) }));
const outcome = (amounts: number[], current: number) => {
  const found = pruneOutcome({ rows: rows(...amounts), current: D(current), reason: null });
  return found && [found.cls, found.action, found.cause ?? null, found.to?.map(Number) ?? null];
};

describe('shareOut', () => {
  it('takes the excess from the newest row first and never past 0', () => {
    expect(shareOut(rows(4, 6), D(5)).map(Number)).toEqual([0, 5]);
    expect(shareOut(rows(6, 4), D(5)).map(Number)).toEqual([1, 4]);
    expect(shareOut(rows(-4, -6), D(-9.5)).map(Number)).toEqual([-3.5, -6]);
  });

  it('leaves the rows of the other sign alone, and the rows still add up', () => {
    expect(shareOut(rows(-4, 10), D(5)).map(Number)).toEqual([-4, 9]);
    expect(shareOut(rows(3, -4, 10), D(1)).map(Number)).toEqual([0, -4, 5]);
  });
});

describe('pruneOutcome', () => {
  it('lowers, removes at 0, and leaves an exact baseline alone', () => {
    expect(outcome([10], 4)).toEqual(['repair', 'lower', null, [4]]);
    expect(outcome([-10], -4)).toEqual(['repair', 'lower', null, [-4]]);
    expect(outcome([10], 0)).toEqual(['repair', 'remove', null, [0]]);
    expect(outcome([5, -5], 0)).toEqual(['repair', 'remove', null, [0, 0]]);
    expect(outcome([10], 10)).toBeNull();
  });

  it('never raises: a difference that grew or changed sign is only reported', () => {
    expect(outcome([10], 11)).toEqual(['review', 'keep', 'grew', null]);
    expect(outcome([-10], -10.01)).toEqual(['review', 'keep', 'grew', null]);
    expect(outcome([10], -4)).toEqual(['review', 'keep', 'sign-changed', null]);
    expect(outcome([0], 3)).toEqual(['review', 'keep', 'grew', null]);
    expect(outcome([5, -5], 3)).toEqual(['review', 'keep', 'grew', null]);
  });

  it('does not take a difference nobody measured for 0', () => {
    const of = (reason: NotMeasured) => pruneOutcome({ rows: rows(7), current: null, reason });
    expect(of('closed-year')).toEqual({ cls: 'closed-year', action: 'keep', cause: 'closed-year' });
    expect(of('not-compared')).toEqual({ cls: 'review', action: 'keep', cause: 'not-compared' });
  });
});

describe('an item without a year, over several open years', () => {
  const ends = (...amounts: number[]) =>
    amounts.map((a, i) => ({ year: { id: `fy${i}`, name: `Y${i}` } as FiscalYear, current: D(a), reason: null }));
  const over = (baseline: number[], ...amounts: number[]) => {
    const found = overOpenYears(rows(...baseline), ends(...amounts));
    const what = pruneOutcome({ ...found, rows: rows(...baseline) });
    return [Number(found.current), found.year?.id, what && [what.action, what.cause ?? null, what.to?.map(Number) ?? null]];
  };

  it('is never lowered below what a later open year needs', () => {
    expect(over([10], 0, 10)).toEqual([10, 'fy1', ['keep', 'later-year-larger', null]]);
    expect(over([10], 4, 10)).toEqual([10, 'fy1', ['keep', 'later-year-larger', null]]);
    expect(over([-10], -4, -12)).toEqual([-12, 'fy1', ['keep', 'later-year-larger', null]]);
    expect(over([10], 0, 4)).toEqual([4, 'fy1', ['lower', null, [4]]]);
    expect(over([10], 10, 0)).toEqual([10, 'fy0', null]);
    expect(over([10], 11, 12)).toEqual([12, 'fy1', ['keep', 'grew', null]]);
  });

  it('looks at the sign of the baseline first, and goes only when every open year is at 0', () => {
    expect(over([10], 5, -7)).toEqual([5, 'fy0', ['lower', null, [5]]]);
    expect(over([10], 0, -3)).toEqual([-3, 'fy1', ['keep', 'sign-changed', null]]);
    expect(over([10], 0, 0)).toEqual([0, 'fy0', ['remove', null, [0]]]);
  });

  it('is not known while one open year is not', () => {
    const [first, second] = ends(0, 0);
    expect(overOpenYears(rows(10), [first!, { year: second!.year, current: null, reason: 'not-compared' }]))
      .toEqual({ year: second!.year, current: null, reason: 'not-compared' });
    expect(overOpenYears(rows(10), [])).toEqual({ year: null, current: null, reason: 'no-open-year' });
  });
});

describe('an item the check still lists with 0.00', () => {
  const listed = (baseline: number) => pruneOutcome({ rows: rows(baseline), current: D(0), reason: null, listedAtZero: true });
  it('keeps its row, which is what covers it', () => {
    expect(listed(0)).toBeNull();
    expect(listed(100)).toEqual({ cls: 'repair', action: 'lower', to: [D(0)] });
  });
});

describe('yearIdOf', () => {
  it('reads the year from the three forms that hold one', () => {
    expect(yearIdOf('ledger-balanced', 'Payment:a@b@fy1')).toBe('fy1');
    expect(yearIdOf('ap-subledger', 'Party:none:fy1')).toBe('fy1');
    expect(yearIdOf('inventory-vs-gl', 'Total:fy1')).toBe('fy1');
    expect([yearIdOf('ar-subledger', 'Party:p1'), yearIdOf('guarantee-register', 'Account:a1'), yearIdOf('ale-vs-journal', 'j1')]).toEqual([null, null, null]);
  });
});

describe('e1-close-baseline', () => {
  it('starts a prune run only for --prune, --undo and --close; everything else stays the capture', () => {
    expect([['--prune'], ['--prune', '--apply'], ['--undo', 'run-1'], ['--close', 'run-1']].map(isPrune)).toEqual([true, true, true, true]);
    expect([[], ['--apply'], ['--check', 'ar-subledger', '--apply', '--allow-existing'], ['--fy', '2026', '--out', 'a.csv']].map(isPrune)).toEqual([false, false, false, false]);
  });
});
