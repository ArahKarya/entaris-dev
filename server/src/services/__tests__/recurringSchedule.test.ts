import { describe, expect, it } from 'vitest';
import { anchorDayToStore, catchUpLimit, dueDaysThrough, isOccurrence, nextOccurrence, onePeriodBefore, upcomingDueDays, type DueSchedule } from '../recurringSchedule';

/** The due day itself and the `n` that follow it. */
function run(frequency: string, start: string, anchor: number | null, n: number): string[] {
  const days = [start];
  for (let i = 0; i < n; i++) days.push(nextOccurrence(frequency, days[i], anchor));
  return days;
}

describe('nextOccurrence', () => {
  it('monthly on the 31st: every month of the year, capped at its last day', () => {
    expect(run('monthly', '2026-01-31', 31, 12)).toEqual([
      '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31',
      '2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31',
    ]);
  });

  it('monthly on the 29th and 30th in a leap and a common year', () => {
    expect(run('monthly', '2028-01-30', 30, 2)).toEqual(['2028-01-30', '2028-02-29', '2028-03-30']);
    expect(run('monthly', '2028-01-29', 29, 2)).toEqual(['2028-01-29', '2028-02-29', '2028-03-29']);
    expect(run('monthly', '2027-01-29', 29, 2)).toEqual(['2027-01-29', '2027-02-28', '2027-03-29']);
  });

  it('quarterly on the 31st, across a year end', () => {
    expect(run('quarterly', '2026-08-31', 31, 3)).toEqual(['2026-08-31', '2026-11-30', '2027-02-28', '2027-05-31']);
  });

  it('yearly on 29 February returns to the 29th in the next leap year', () => {
    expect(run('yearly', '2028-02-29', 29, 4)).toEqual(['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  });

  it('daily and weekly add days across month and year ends, whatever the anchor', () => {
    expect(nextOccurrence('daily', '2026-12-31', 5)).toBe('2027-01-01');
    expect(nextOccurrence('weekly', '2028-02-26')).toBe('2028-03-04');
  });

  it('without an anchor the day of the due day is used', () => {
    expect(nextOccurrence('monthly', '2026-04-10')).toBe('2026-05-10');
    expect(nextOccurrence('monthly', '2026-01-31', null)).toBe('2026-02-28');
  });

  it('an anchor other than the first due day takes over from the second one', () => {
    expect(run('monthly', '2026-01-20', 5, 2)).toEqual(['2026-01-20', '2026-02-05', '2026-03-05']);
  });

  it('refuses an unknown frequency instead of guessing one', () => {
    expect(() => nextOccurrence('hourly', '2026-01-01')).toThrow(expect.objectContaining({ code: 'RECURRING_FREQUENCY_INVALID' }));
  });
});

describe('anchorDayToStore', () => {
  it('create: the day sent, else the day of the next run; yearly always follows the date', () => {
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-02-28', dayOfMonth: 31 })).toBe(31);
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-01-31' })).toBe(31);
    expect(anchorDayToStore({ frequency: 'quarterly', nextRunDay: '2026-01-30', dayOfMonth: null })).toBe(30);
    // The form hides the field for a yearly template but may still send a leftover value.
    expect(anchorDayToStore({ frequency: 'yearly', nextRunDay: '2026-12-31', dayOfMonth: 5 })).toBe(31);
    expect(anchorDayToStore({ frequency: 'weekly', nextRunDay: '2026-01-31' })).toBeNull();
  });

  it('update: keeps the stored anchor unless another day is sent or it is cleared', () => {
    const previous = { frequency: 'monthly', nextRunDay: '2026-02-28', dayOfMonth: 31 };
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-02-28', previous })).toBe(31);
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-03-15', previous })).toBe(31);
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-03-15', dayOfMonth: 15, previous })).toBe(15);
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-03-15', dayOfMonth: null, previous })).toBe(15);
  });

  it('update of a yearly template: the 29th survives an edit in a common year, a new date replaces it', () => {
    const previous = { frequency: 'yearly', nextRunDay: '2029-02-28', dayOfMonth: 29 };
    expect(anchorDayToStore({ frequency: 'yearly', nextRunDay: '2029-02-28', dayOfMonth: 29, previous })).toBe(29);
    expect(anchorDayToStore({ frequency: 'yearly', nextRunDay: '2029-03-10', dayOfMonth: 29, previous })).toBe(10);
    expect(anchorDayToStore({ frequency: 'yearly', nextRunDay: '2026-02-10', previous: { frequency: 'monthly', nextRunDay: '2026-02-10', dayOfMonth: 31 } })).toBe(10);
  });

  it('a daily template switched to monthly takes the day of its next run', () => {
    const previous = { frequency: 'daily', nextRunDay: '2026-05-12', dayOfMonth: null };
    expect(anchorDayToStore({ frequency: 'monthly', nextRunDay: '2026-05-12', previous })).toBe(12);
  });
});

const schedule = (over: Partial<DueSchedule> = {}): DueSchedule =>
  ({ frequency: 'monthly', nextDay: '2026-01-31', anchorDay: 31, endDay: null, ...over });

describe('dueDaysThrough', () => {
  it('lists the due days up to and including the day, and none before the next one', () => {
    expect(dueDaysThrough(schedule(), '2026-03-31')).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect(dueDaysThrough(schedule(), '2026-01-30')).toEqual([]);
  });

  it('stops at the end date, the end date included', () => {
    expect(dueDaysThrough(schedule({ endDay: '2026-02-28' }), '2026-12-31')).toEqual(['2026-01-31', '2026-02-28']);
    expect(dueDaysThrough(schedule({ endDay: '2026-02-27' }), '2026-12-31')).toEqual(['2026-01-31']);
  });

  it('automatic limits: 7 daily, 4 weekly, 3 monthly or longer', () => {
    expect(['daily', 'weekly', 'monthly', 'quarterly', 'yearly'].map(catchUpLimit)).toEqual([7, 4, 3, 3, 3]);
  });
});

describe('upcomingDueDays', () => {
  const schedule = (over: Partial<DueSchedule> = {}): DueSchedule => ({ frequency: 'monthly', nextDay: '2457-01-31', anchorDay: 31, endDay: null, ...over });

  it('lists the next due days from the anchor day, without an end', () => {
    expect(upcomingDueDays(schedule(), 3)).toEqual({ dueDays: ['2457-01-31', '2457-02-28', '2457-03-31'], ends: false });
  });

  it('says when no due day follows, the end date included', () => {
    expect(upcomingDueDays(schedule({ endDay: '2457-02-28' }), 3)).toEqual({ dueDays: ['2457-01-31', '2457-02-28'], ends: true });
    expect(upcomingDueDays(schedule({ endDay: '2457-03-31' }), 3).ends).toBe(true);
    expect(upcomingDueDays(schedule({ endDay: '2457-04-30' }), 3).ends).toBe(false);
    expect(upcomingDueDays(schedule({ endDay: '2457-01-30' }), 3)).toEqual({ dueDays: [], ends: true });
  });
});

describe('onePeriodBefore', () => {
  it('goes one period back; the last day of a month goes back to a last day', () => {
    const cases: [string, string, string][] = [
      ['daily', '2026-03-01', '2026-02-28'], ['weekly', '2026-03-02', '2026-02-23'],
      ['monthly', '2026-04-15', '2026-03-15'], ['monthly', '2026-04-30', '2026-03-31'], ['monthly', '2026-03-31', '2026-02-28'],
      ['monthly', '2026-03-30', '2026-02-28'], ['quarterly', '2026-01-31', '2025-10-31'], ['yearly', '2028-02-29', '2027-02-28'],
    ];
    for (const [frequency, day, before] of cases) expect(onePeriodBefore(frequency, day), `${frequency} ${day}`).toBe(before);
  });
});

describe('isOccurrence', () => {
  it('monthly: the anchor day, capped in short months', () => {
    const s = schedule({ nextDay: '2026-05-31' });
    expect(['2026-02-28', '2026-04-30', '2024-02-29'].every((day) => isOccurrence(s, day))).toBe(true);
    expect(['2026-02-27', '2026-03-28', '2026-03-30'].some((day) => isOccurrence(s, day))).toBe(false);
  });

  it('quarterly and yearly: only their own months; weekly: only its weekday', () => {
    const quarterly = schedule({ frequency: 'quarterly', nextDay: '2026-04-30' });
    expect([isOccurrence(quarterly, '2026-01-31'), isOccurrence(quarterly, '2025-10-31'), isOccurrence(quarterly, '2026-03-31')]).toEqual([true, true, false]);
    const yearly = schedule({ frequency: 'yearly', nextDay: '2028-02-29', anchorDay: 29 });
    expect([isOccurrence(yearly, '2027-02-28'), isOccurrence(yearly, '2027-03-29')]).toEqual([true, false]);
    const weekly = schedule({ frequency: 'weekly', nextDay: '2026-01-15', anchorDay: null });
    expect([isOccurrence(weekly, '2026-01-08'), isOccurrence(weekly, '2026-01-09')]).toEqual([true, false]);
  });
});
