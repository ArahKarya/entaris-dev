import { describe, expect, it } from 'vitest';
import { isBefore, shiftDate, unusualDates } from './unusual-dates';

const TODAY = '2026-12-26';

describe('unusual dates (S14 #28)', () => {
  it('asks about a date in the future and one of more than a year ago', () => {
    expect(unusualDates([{ label: 'Tanggal Invoice', value: '2026-12-27', kind: 'event' }], TODAY))
      .toEqual(['Tanggal Invoice 27 Des 2026 belum terjadi (hari ini 26 Des 2026).']);
    expect(unusualDates([{ label: 'Tanggal Invoice', value: '2025-12-25', kind: 'event' }], TODAY))
      .toEqual(['Tanggal Invoice 25 Des 2025 sudah lebih dari setahun yang lalu.']);
  });

  it('is silent for today, an old document of this year and an empty date', () => {
    expect(unusualDates([
      { label: 'A', value: TODAY, kind: 'event' }, { label: 'B', value: '2026-01-02', kind: 'event' },
      { label: 'C', value: '', kind: 'event' }, { label: 'D', value: '2001-01-01', kind: 'past' },
    ], TODAY)).toEqual([]);
  });

  it('asks about a due date of more than a year later, not about one in the future', () => {
    const due = (value: string) => unusualDates([{ label: 'Jatuh Tempo', value, kind: 'due', from: '2026-12-01' }], TODAY);
    expect(due('2027-12-01')).toEqual([]);
    expect(due('2028-01-01')).toEqual(['Jatuh Tempo 01 Jan 2028 lebih dari setahun setelah 01 Des 2026.']);
  });

  it('knows the impossible order and shifts days', () => {
    expect(isBefore('2026-12-20', '2026-12-25')).toBe(true);
    expect(isBefore('2026-12-25', '2026-12-25')).toBe(false);
    expect(isBefore('', '2026-12-25')).toBe(false);
    expect(shiftDate('2026-11-01', { days: 30 })).toBe('2026-12-01');
    expect(shiftDate('', { days: 30 })).toBe('');
  });
});
