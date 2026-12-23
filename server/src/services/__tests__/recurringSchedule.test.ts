import { describe, expect, it } from 'vitest';
import { anchorDayToStore, nextOccurrence } from '../recurringSchedule';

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
