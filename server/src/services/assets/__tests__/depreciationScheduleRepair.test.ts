import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { planAssetScheduleRepair, type ScheduleRepairAsset, type YearStateOf } from '../depreciationScheduleRepair';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const ALL_OPEN: YearStateOf = () => 'open';
/** Years closed before `day`, open from then on. */
const closedBefore = (day: string): YearStateOf => (d) => (d < day ? 'closed' : 'open');

/** `[month 'YYYY-MM', amount, posted?]` per entry, numbered from 1. */
type Row = [month: string, amount: Prisma.Decimal.Value, state?: 'posted' | 'voided' | 'no-journal'];

function asset(rows: Row[], over: Partial<ScheduleRepairAsset> = {}): ScheduleRepairAsset {
  const cost = over.acquisitionCost ?? rows.reduce((s, r) => s.add(D(r[1])), D(0));
  const live = rows.filter((r) => r[2] === 'posted').reduce((s, r) => s.add(D(r[1])), over.openingAccumulated ?? D(0));
  return {
    id: 'a', assetNumber: 'FA-1', name: 'Mesin', status: 'Active', acquisitionDate: day('2451-01-31'),
    acquisitionCost: cost, salvageValue: D(0), usefulLifeMonths: rows.length, depreciationMethod: 'straight_line', depreciationStart: 'NEXT_MONTH',
    accumulatedDepreciation: live, bookValue: cost.sub(live), openingAccumulated: D(0), openingAsOf: null,
    depreciationEntries: rows.map(([month, amount, state], i) => ({
      id: `e${i + 1}`, seq: i + 1, periodDate: day(`${month}-01`), amount: D(amount), isPosted: state !== undefined,
      journalEntry: state === 'posted' ? { status: 'Submitted' as const } : state === 'voided' ? { status: 'Cancelled' as const } : null,
    })),
    ...over,
  };
}

/** Action, seq, from and to of each planned row. */
const plan = (a: ScheduleRepairAsset, yearStateOf: YearStateOf = ALL_OPEN) =>
  planAssetScheduleRepair(a, yearStateOf).map((r) => [r.action, r.seq, r.from, r.to]);

describe('planAssetScheduleRepair: months', () => {
  it('31 January: Mar, Mar, May, May becomes Feb, Mar, Apr, May', () => {
    expect(plan(asset([['2451-03', 100], ['2451-03', 100], ['2451-05', 100], ['2451-05', 100]]))).toEqual([
      ['shift-month', 1, '2451-03-01', '2451-02-01'],
      ['shift-month', 3, '2451-05-01', '2451-04-01'],
    ]);
  });

  it('acquired on the 30th: only February was skipped, also across a year end and in a leap year', () => {
    const rows: Row[] = [['2451-12', 1], ['2452-01', 1], ['2452-03', 1], ['2452-03', 1], ['2452-04', 1]];
    expect(plan(asset(rows, { acquisitionDate: day('2451-11-30') }))).toEqual([['shift-month', 3, '2452-03-01', '2452-02-01']]);
    // 2452 is a leap year: the 29th exists in February, so nothing was skipped.
    const leap: Row[] = [['2452-01', 1], ['2452-02', 1], ['2452-03', 1]];
    expect(plan(asset(leap, { acquisitionDate: day('2451-12-29') }))).toEqual([]);
  });

  it('a right schedule, one with the zero rows left out, and a repaired one need nothing', () => {
    expect(plan(asset([['2451-02', 100], ['2451-03', 100], ['2451-04', 100]]))).toEqual([]);
    const onlyLast = asset([['2451-02', 0], ['2451-03', 0], ['2451-04', '0.01']]);
    expect(plan({ ...onlyLast, depreciationEntries: onlyLast.depreciationEntries.slice(2) })).toEqual([]);
  });

  it('an asset depreciated from its purchase month is right as it is; the old rule would call it a month early', () => {
    const rows: Row[] = [['2451-01', 100, 'posted'], ['2451-02', 100], ['2451-03', 100]];
    expect(plan(asset(rows, { depreciationStart: 'PURCHASE_MONTH' }))).toEqual([]);
  });

  it('posted entries stay; a month that still holds two entries is reported', () => {
    const rows = plan(asset([['2451-03', 100, 'posted'], ['2451-03', 100, 'posted'], ['2451-05', 100], ['2451-05', 100]]));
    expect(rows).toEqual([
      ['shift-month', 3, '2451-05-01', '2451-04-01'],
      ['double-month', null, '2451-03-01', null],
    ]);
  });

  it('one of two entries of a month is posted: the other fills the skipped month, whichever number it has', () => {
    const later: Row[] = [['2451-03', 100], ['2451-03', 100, 'posted'], ['2451-05', 100], ['2451-05', 100]];
    expect(plan(asset(later))).toEqual([
      ['shift-month', 1, '2451-03-01', '2451-02-01'],
      ['shift-month', 3, '2451-05-01', '2451-04-01'],
    ]);
    const earlier: Row[] = [['2451-03', 100, 'posted'], ['2451-03', 100], ['2451-05', 100, 'posted'], ['2451-05', 100]];
    expect(plan(asset(earlier))).toEqual([
      ['swap-seq', 1, '1', '2'], ['swap-seq', 2, '2', '1'], ['shift-month', 2, '2451-03-01', '2451-02-01'],
      ['swap-seq', 3, '3', '4'], ['swap-seq', 4, '4', '3'], ['shift-month', 4, '2451-05-01', '2451-04-01'],
    ]);
  });

  it('numbers are not exchanged when the unposted entry cannot move or goes away', () => {
    const rows: Row[] = [['2451-03', 100, 'posted'], ['2451-03', 100]];
    expect(plan(asset(rows), closedBefore('2451-03-01'))).toEqual([
      ['closed-year', 2, '2451-03-01', '2451-02-01'], ['double-month', null, '2451-03-01', null],
    ]);
    expect(plan(asset(rows, { openingAsOf: day('2451-03-01') }))).toEqual([['double-month', null, '2451-03-01', null]]);
    expect(plan(asset([['2451-03', 100, 'posted'], ['2451-03', 0]]))).toEqual([['delete-zero', 2, '2451-03-01', null]]);
  });

  it('an entry of an open year does not move to a month without a fiscal year; future months do move', () => {
    const rows: Row[] = [['2451-07', 100], ['2451-07', 100], ['2451-08', 100]];
    const over = { acquisitionDate: day('2451-05-31') };
    const from = (first: string): YearStateOf => (d) => (d < first ? 'none' : 'open');
    expect(plan(asset(rows, over), from('2451-07-01'))).toEqual([
      ['missing-year', 1, '2451-07-01', '2451-06-01'], ['double-month', null, '2451-07-01', null],
    ]);
    expect(plan(asset([['2451-07', 100, 'posted'], ['2451-07', 100], ['2451-08', 100]], over), from('2451-07-01')).map((r) => r[0]))
      .toEqual(['missing-year', 'double-month']);
    expect(plan(asset(rows, over), () => 'none')).toEqual([['shift-month', 1, '2451-07-01', '2451-06-01']]);
    // Its amount can still be corrected, and an entry of 0 still blocks the close of the open year.
    const zero = asset([['2451-07', 0], ['2451-07', 0]], { ...over, acquisitionCost: D(500), salvageValue: D(500), bookValue: D(500) });
    expect(plan(zero, from('2451-07-01')).map((r) => r[0])).toEqual(['delete-zero', 'delete-zero']);
  });

  it('an entry in, or belonging to, a closed year is only reported', () => {
    const rows: Row[] = [['2451-03', 100], ['2451-03', 100], ['2451-05', 100], ['2451-05', 100]];
    expect(plan(asset(rows), closedBefore('2451-03-01'))).toEqual([
      ['closed-year', 1, '2451-03-01', '2451-02-01'],
      ['shift-month', 3, '2451-05-01', '2451-04-01'],
      ['double-month', null, '2451-03-01', null],
    ]);
    expect(plan(asset(rows), closedBefore('2452-01-01')).map((r) => r[0])).toEqual([
      'closed-year', 'closed-year', 'closed-year', 'closed-year', 'double-month', 'double-month',
    ]);
  });

  it('an opening asset keeps its own first month, and no entry moves to before the opening day', () => {
    const opening = { openingAsOf: day('2452-01-01'), openingAccumulated: D(50), acquisitionCost: D(350) };
    expect(plan(asset([['2452-01', 100], ['2452-02', 100], ['2452-03', 100]], opening))).toEqual([]);
    const legacy = asset([['2451-03', 100], ['2451-03', 100], ['2451-05', 100], ['2451-05', 100]],
      { openingAsOf: day('2451-03-01'), openingAccumulated: D(10), acquisitionCost: D(410) });
    expect(plan(legacy)).toEqual([['shift-month', 3, '2451-05-01', '2451-04-01'], ['double-month', null, '2451-03-01', null]]);
  });

  it('months that follow no rule are reported and left alone', () => {
    expect(plan(asset([['2451-02', 100], ['2451-06', 100], ['2451-04', 100]]))).toEqual([['unknown-schedule', null, null, null]]);
  });
});

describe('planAssetScheduleRepair: amounts', () => {
  it('the rounding rest goes to the last unposted entry', () => {
    const third = '333333.33';
    expect(plan(asset([['2451-02', third], ['2451-03', third], ['2451-04', third]], { acquisitionCost: D(1_000_000), bookValue: D(1_000_000) })))
      .toEqual([['fix-rounding', 3, '333333.33', '333333.34']]);
    const lastPosted: Row[] = [['2451-02', third], ['2451-03', third], ['2451-04', third, 'posted']];
    expect(plan(asset(lastPosted, { acquisitionCost: D(1_000_000), bookValue: D('666666.67') }))).toEqual([['fix-rounding', 2, '333333.33', '333333.34']]);
  });

  it('a difference beyond rounding, or without an unposted entry, is reported', () => {
    const over = { acquisitionCost: D(1000), bookValue: D(1000) };
    expect(plan(asset([['2451-02', 300], ['2451-03', 300]], over))).toEqual([['total-differs', null, '600.00', '1000.00']]);
    expect(plan(asset([['2451-02', '0.50', 'posted'], ['2451-03', '0.50', 'posted']], { acquisitionCost: D('1.01'), bookValue: D('0.01') })))
      .toEqual([['total-differs', null, '1.00', '1.01']]);
    // An asset whose schedule was never written.
    expect(plan(asset([], { ...over, usefulLifeMonths: 12 }))).toEqual([['total-differs', null, '0.00', '1000.00']]);
  });

  it('unposted entries of 0 are deleted instead of moved; posted ones and those of a closed year stay', () => {
    const zero = asset([['2451-03', 0], ['2451-03', 0]], { acquisitionCost: D(500), salvageValue: D(500), bookValue: D(500) });
    expect(plan(zero)).toEqual([['delete-zero', 1, '2451-03-01', null], ['delete-zero', 2, '2451-03-01', null]]);
    expect(plan(zero, () => 'closed').map((r) => r[0])).toEqual(['closed-year', 'closed-year', 'double-month']);
  });

  it('salvage above cost and an asset that is not depreciated: the schedule is left alone', () => {
    expect(plan(asset([['2451-03', -50]], { acquisitionCost: D(50), salvageValue: D(100), bookValue: D(1) })))
      .toEqual([['salvage-above-cost', null, '100.00', '50.00']]);
    expect(plan(asset([], { acquisitionCost: D(900), bookValue: D(900), depreciationMethod: 'none', usefulLifeMonths: 0 }))).toEqual([]);
  });
});

describe('planAssetScheduleRepair: balances', () => {
  it('accumulated = opening + posted entries with an active journal; book value follows', () => {
    const rows: Row[] = [['2451-02', 100, 'posted'], ['2451-03', 100, 'voided'], ['2451-04', 100, 'no-journal'], ['2451-05', 100]];
    const a = asset(rows, {
      openingAccumulated: D(40), openingAsOf: day('2451-02-01'), acquisitionCost: D(440), accumulatedDepreciation: D(300), bookValue: D(140),
    });
    expect(plan(a)).toEqual([
      ['posted-without-journal', 2, '2451-03-01', null],
      ['posted-without-journal', 3, '2451-04-01', null],
      ['recompute-accumulated', null, '300.00', '140.00'],
      ['recompute-book-value', null, '140.00', '300.00'],
    ]);
  });

  it('a disposed asset gives one report row that names the findings, or none', () => {
    const rows: Row[] = [['2451-03', 100, 'posted'], ['2451-03', 100, 'posted'], ['2451-05', 100]];
    const [row, ...rest] = planAssetScheduleRepair(asset(rows, { status: 'Disposed' }), ALL_OPEN);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ action: 'disposed-asset', detail: 'not repaired: shift-month, double-month' });
    expect(plan(asset([['2451-02', 100]], { status: 'Disposed' }), () => 'closed')).toEqual([]);
  });
});
