import { describe, expect, it } from 'vitest';
import { acquisitionDayOf } from '../fixedAssetCreate';

describe('acquisitionDayOf', () => {
  it.each([
    ['2026-03-05', '2026-03-05'],
    ['2028-02-29', '2028-02-29'],
    ['1900-01-01', '1900-01-01'],
    // Local midnight and late evening UTC belong to the WIB day.
    ['2026-03-04T17:00:00.000Z', '2026-03-05'],
    ['2026-03-05T00:00:00.000Z', '2026-03-05'],
    ['2026-03-05T00:00:00+07:00', '2026-03-05'],
  ])('%s is %s', (value, day) => {
    expect(acquisitionDayOf(value)).toBe(day);
  });

  it.each([
    '05/03/2026', '02/31/2026', '5 March 2026', '2026', '2026-03', '2026-3-5', '2026-2-31', '2026-02-31',
    '2026-02-31T00:00:00Z', '2026-02-29', '2026-13-01', '2026-03-05Tabc', '2026-03-05 10:00', '20260-01-15',
    '0206-01-15', '1899-12-31', '3000-01-01', 'kemarin', '',
  ])('refuses "%s"', (value) => {
    expect(() => acquisitionDayOf(value)).toThrow('Tanggal akuisisi tidak valid.');
  });
});
