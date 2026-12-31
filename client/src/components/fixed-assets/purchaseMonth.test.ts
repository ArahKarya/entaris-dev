import { describe, expect, it } from 'vitest';
import { firstDepreciationMonth, isLandOrBuildingAccount } from './purchaseMonth';

describe('firstDepreciationMonth', () => {
  it.each([
    ['2027-03-15', '2027-01-01', 'Maret 2027'],
    ['2027-01-01', '2027-01-01', 'Januari 2027'],
    ['2026-12-31', '2027-01-01', 'Januari 2027'],
    ['2026-10-31', '2027-01-01', 'November 2026'],
    ['2026-10-31', null, 'Oktober 2026'],
  ])('bought %s, purchase month from %s: %s', (day, from, month) => {
    expect(firstDepreciationMonth(day, from)).toBe(month);
  });
});

describe('isLandOrBuildingAccount', () => {
  it('is true for land and buildings only', () => {
    expect(['1.6.1', '1.6.2', '1.6.2.1', '1.6.3', '1.6.10', '1.6', undefined].map(isLandOrBuildingAccount))
      .toEqual([true, true, true, false, false, false, false]);
  });
});
