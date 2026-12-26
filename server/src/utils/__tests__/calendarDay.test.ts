import { describe, expect, it } from 'vitest';
import { isCalendarDate } from '../calendarDay';

describe('isCalendarDate', () => {
  it.each(['2026-02-28', '2028-02-29', '2026-03-01T00:00:00.000Z', '2026-03-01T08:30:00+07:00'])('takes %s', (value) => {
    expect(isCalendarDate(value)).toBe(true);
  });
  it.each([null, undefined, '', '2026-02-31', '2026-02-29', '2026-13-01', '2026-02', '05/03/2026', 'besok', '2026-03-01T99:00', '2026-03-01x'])('refuses %s', (value) => {
    expect(isCalendarDate(value)).toBe(false);
  });
});
