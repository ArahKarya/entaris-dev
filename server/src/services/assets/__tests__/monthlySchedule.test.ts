import { afterEach, describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  buildMonthlySchedule, DEPRECIATION_STARTS, depreciationOriginDay, depreciationStartOf, firstDepreciationPeriod, firstPeriodFrom, lastCostJournalDay,
  type DepreciationStart,
} from '../monthlySchedule';

const D = (v: Decimal.Value) => new Decimal(v);

/** Schedule of an asset acquired on `day`, as `YYYY-MM-DD amount` lines. */
function schedule(day: string, total: Decimal.Value, months: number, start: DepreciationStart = 'NEXT_MONTH'): string[] {
  return buildMonthlySchedule({ total: D(total), months, firstPeriod: firstDepreciationPeriod(day, start) })
    .map((r) => `${r.periodDate.toISOString().slice(0, 10)} ${r.amount.toFixed(2)}`);
}
const monthsOf = (day: string, months: number) => schedule(day, months * 100, months).map((l) => l.slice(0, 10));

const hostTz = process.env.TZ;
afterEach(() => {
  if (hostTz === undefined) delete process.env.TZ;
  else process.env.TZ = hostTz;
});

describe('depreciation from the purchase month', () => {
  it('bought 15 March 2027 for 24,000,000 over 48 months: 48 rows of 500,000 from March 2027 to February 2031', () => {
    const rows = schedule('2027-03-15', 24_000_000, 48, 'PURCHASE_MONTH');
    expect(rows).toHaveLength(48);
    expect([rows[0], rows[47]]).toEqual(['2027-03-01 500000.00', '2031-02-01 500000.00']);
    expect(schedule('2027-03-15', 24_000_000, 48)[0]).toBe('2027-04-01 500000.00');
  });

  it('the company start date decides by the day of purchase; without one every asset follows the new rule', () => {
    expect(['2027-03-31', '2027-04-01', '2027-04-02'].map((day) => depreciationStartOf(day, '2027-04-01'))).toEqual(['NEXT_MONTH', 'PURCHASE_MONTH', 'PURCHASE_MONTH']);
    expect(depreciationStartOf('1999-01-01', null)).toBe('PURCHASE_MONTH');
    // The last asset of the old rule and the first of the new one start in the same month.
    expect([firstDepreciationPeriod('2027-03-31', 'NEXT_MONTH'), firstDepreciationPeriod('2027-04-01', 'PURCHASE_MONTH')]).toEqual(['2027-04', '2027-04']);
  });

  it('the purchase month is journalled on the day the register counts the asset from, later months on their 1st', () => {
    expect(depreciationOriginDay('2027-03-01', '2027-03-15', 'PURCHASE_MONTH')).toBe('2027-03-15');
    expect(depreciationOriginDay('2027-04-01', '2027-03-15', 'PURCHASE_MONTH')).toBe('2027-04-01');
    expect(depreciationOriginDay('2027-04-01', '2027-04-20', 'NEXT_MONTH')).toBe('2027-04-01');
  });

  it('the journal of the cost: up to the first row, or up to the end of the purchase month', () => {
    expect(lastCostJournalDay('2027-04-01', 'NEXT_MONTH')).toBe('2027-04-01');
    expect(lastCostJournalDay('2028-02-01', 'PURCHASE_MONTH')).toBe('2028-02-29');
  });

  it('under both rules the schedule adds up to the depreciable amount', () => {
    for (const start of DEPRECIATION_STARTS) {
      for (const [day, total, months] of [['2027-01-31', 1, 7], ['2028-02-29', '98765432.19', 97], ['2027-12-31', 1000, 13], ['2027-06-15', '0.05', 12]] as const) {
        const sum = schedule(day, total, months, start).reduce((s, line) => s.add(line.split(' ')[1]!), D(0));
        expect(sum.toFixed(2)).toBe(D(total).toFixed(2));
      }
    }
  });
});

describe('monthly depreciation schedule', () => {
  it.each(['2026-01-01', '2026-01-28', '2026-01-29', '2026-01-30', '2026-01-31'])('acquired %s: every month from February, none skipped or doubled', (day) => {
    expect(monthsOf(day, 6)).toEqual(['2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01', '2026-07-01']);
  });

  it('31 August and 31 December: the next month, across the year end', () => {
    expect(monthsOf('2026-08-31', 6)).toEqual(['2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01']);
    expect(monthsOf('2026-12-31', 2)).toEqual(['2027-01-01', '2027-02-01']);
  });

  it('leap year: 29 and 31 January 2028 start in February, 29 February in March', () => {
    expect(monthsOf('2028-01-29', 2)).toEqual(['2028-02-01', '2028-03-01']);
    expect(monthsOf('2028-01-31', 2)).toEqual(['2028-02-01', '2028-03-01']);
    expect(monthsOf('2028-02-29', 2)).toEqual(['2028-03-01', '2028-04-01']);
  });

  it('gives the same instants on a UTC, a WIB and a negative-offset host', () => {
    const instants = ['UTC', 'Asia/Jakarta', 'America/New_York'].map((tz) => {
      process.env.TZ = tz;
      return buildMonthlySchedule({ total: D(1_000_000), months: 14, firstPeriod: '2026-02' }).map((r) => r.periodDate.toISOString());
    });
    expect(instants[0][0]).toBe('2026-02-01T00:00:00.000Z');
    expect(instants[1]).toEqual(instants[0]);
    expect(instants[2]).toEqual(instants[0]);
  });

  it('rounds down and lets the last month take the rest: 1,000,000 over 3 months', () => {
    expect(schedule('2026-01-31', 1_000_000, 3)).toEqual(['2026-02-01 333333.33', '2026-03-01 333333.33', '2026-04-01 333333.34']);
  });

  it('adds up to the total exactly and numbers the months from 1', () => {
    for (const [total, months] of [[170_000_000, 96], [100, 7], ['12345678.91', 1200], [5, 1]] as const) {
      const rows = buildMonthlySchedule({ total: D(total), months, firstPeriod: '2026-02' });
      expect(rows.reduce((sum, r) => sum.add(r.amount), D(0)).toFixed(2)).toBe(D(total).toFixed(2));
      expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: months }, (_, i) => i + 1));
    }
  });

  it('an opening position starts in the first month whose 1st is on or after its day', () => {
    expect(['2026-01-01', '2026-01-02', '2026-01-31', '2026-12-15'].map(firstPeriodFrom)).toEqual(['2026-01', '2026-02', '2026-02', '2027-01']);
  });

  it('salvage equal to the cost (total 0): no rows', () => {
    expect(schedule('2026-01-31', 0, 12)).toEqual([]);
  });

  it('a monthly amount under 0.01: only the last month, which keeps its month number', () => {
    const rows = buildMonthlySchedule({ total: D('0.05'), months: 12, firstPeriod: '2026-02' });
    expect(rows.map((r) => ({ ...r, amount: r.amount.toFixed(2) }))).toEqual([
      { seq: 12, periodDate: new Date('2027-01-01T00:00:00.000Z'), amount: '0.05' },
    ]);
  });

  it('refuses a negative total, a bad month count and a bad first period', () => {
    expect(() => buildMonthlySchedule({ total: D(-1), months: 12, firstPeriod: '2026-02' })).toThrow(RangeError);
    expect(() => buildMonthlySchedule({ total: D(1), months: 0, firstPeriod: '2026-02' })).toThrow(RangeError);
    expect(() => buildMonthlySchedule({ total: D(1), months: 12, firstPeriod: '2026-13' })).toThrow(RangeError);
  });
});
