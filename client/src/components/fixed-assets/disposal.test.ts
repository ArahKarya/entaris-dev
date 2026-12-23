import { describe, expect, it } from 'vitest';
import { arrearsMonths, businessDay, periodMonth } from './disposal';

const entry = (id: string, periodDate: string, over: { isPosted?: boolean; amount?: string } = {}) => ({
  id, periodDate, amount: '1000000.00', isPosted: false, journalEntryId: null, ...over,
});
const year = (y: number, isClosed: boolean) => ({
  id: `fy-${y}`, name: String(y), startDate: `${y}-01-01T00:00:00.000Z`, endDate: `${y}-12-31T00:00:00.000Z`, isClosed,
});
const months = (rows: { periodDate: string }[]) => rows.map((r) => periodMonth(r.periodDate));

describe('businessDay', () => {
  it('keeps a date-only value and moves local midnight to its WIB day', () => {
    expect(businessDay('2097-02-01T00:00:00.000Z')).toBe('2097-02-01');
    expect(businessDay('2097-01-31T17:00:00.000Z')).toBe('2097-02-01');
  });
});

describe('arrearsMonths', () => {
  const today = '2097-04-15';
  const entries = [
    entry('gone', '2095-12-01T00:00:00.000Z'),
    entry('closed-posted', '2096-10-01T00:00:00.000Z', { isPosted: true }),
    entry('closed-zero', '2096-11-01T00:00:00.000Z', { amount: '0' }),
    entry('closed', '2096-12-01T00:00:00.000Z'),
    entry('open', '2097-01-01T00:00:00.000Z'),
    entry('open-local', '2097-01-31T17:00:00.000Z'),
    entry('future', '2097-05-01T00:00:00.000Z'),
  ];

  it('offers unposted months of a closed year and from before the first year, not the open ones', () => {
    expect(months(arrearsMonths(entries, [year(2096, true), year(2097, false)], null, today))).toEqual(['2095-12', '2096-12']);
  });

  it('offers months of an open year that lie before the stored cut-over date', () => {
    expect(months(arrearsMonths(entries, [year(2096, true), year(2097, false)], '2097-02-01', today))).toEqual(['2095-12', '2096-12', '2097-01']);
  });

  it('names the schedule row to post', () => {
    const [first] = arrearsMonths(entries, [year(2096, true), year(2097, false)], null, today);
    expect(first).toEqual({ entryId: 'gone', periodDate: '2095-12-01T00:00:00.000Z', amount: '1000000.00' });
  });

  it('does not offer months after the newest year, nor anything without a year', () => {
    expect(months(arrearsMonths(entries, [year(2096, true)], null, today))).toEqual(['2095-12', '2096-12']);
    expect(arrearsMonths(entries, [], null, today)).toEqual([]);
  });
});
