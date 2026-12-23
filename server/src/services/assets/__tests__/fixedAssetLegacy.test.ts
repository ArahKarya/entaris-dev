import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { closedMonthsCharge, lastLinkDay, respreadSchedule, LEGACY_SCHEDULE_MISSING, type ScheduleEntry } from '../fixedAssetLegacy';
import { OPENING_ACCUMULATED_TOO_HIGH, OPENING_REMAINING_MONTHS_REQUIRED } from '../fixedAssetCreate';
import { CLOSED_MONTHS_NOT_APPLICABLE } from '../fixedAssetOpening';

const D = (v: Decimal.Value) => new Decimal(v);

/** Entries from January 2026, one per amount; the first `posted` of them are posted. */
const entries = (amounts: readonly Decimal.Value[], posted = 0): ScheduleEntry[] => amounts.map((amount, i) => ({
  id: `e${i + 1}`, seq: i + 1, periodDate: new Date(Date.UTC(2026, i, 1)), amount: D(amount), isPosted: i < posted,
}));
const respread = (over: Partial<Parameters<typeof respreadSchedule>[0]>) => {
  const rows = over.entries ?? entries([25, 25, 25, 25]);
  const posted = rows.filter((e) => e.isPosted).reduce((sum, e) => sum.plus(e.amount), D(0));
  const { dropped, kept, added } = respreadSchedule({ total: D(100), opening: null, entries: rows, posted, ...over });
  return {
    dropped,
    kept: kept.map((e) => `${e.id} ${e.amount.toFixed(2)}`),
    added: added.map((r) => `${r.seq} ${r.periodDate.toISOString().slice(0, 7)} ${r.amount.toFixed(2)}`),
  };
};
const opening = (accumulated: Decimal.Value, asOf = '2026-01-01') => ({ accumulated: D(accumulated), asOf });

describe('respreadSchedule', () => {
  it('spreads what is left over the unposted months, the last one taking the rest', () => {
    expect(respread({ entries: entries([25, 25, 25, 25], 1), opening: opening(10) }))
      .toEqual({ dropped: [], kept: ['e2 21.66', 'e3 21.66', 'e4 21.68'], added: [] });
  });

  it('drops unposted months before the opening day, also when that day is not the 1st', () => {
    expect(respread({ opening: opening(40, '2026-02-15') })).toEqual({ dropped: ['e1', 'e2'], kept: ['e3 30.00', 'e4 30.00'], added: [] });
  });

  it('drops months that would hold 0, and all of them when nothing is left', () => {
    expect(respread({ opening: opening('99.98') })).toEqual({ dropped: ['e1', 'e2', 'e3'], kept: ['e4 0.02'], added: [] });
    expect(respread({ opening: opening(100) })).toEqual({ dropped: ['e1', 'e2', 'e3', 'e4'], kept: [], added: [] });
  });

  it('old schedules rounded each month: a cent per posted month more or less is not an amount', () => {
    const settled = { dropped: [], kept: [], added: [] };
    expect(respread({ entries: entries(['33.33', '33.33', '33.33'], 3) })).toEqual(settled);
    expect(respread({ entries: entries(['33.34', '33.34', '33.34'], 3) })).toEqual(settled);
    expect(() => respread({ entries: entries(['33.40', '33.40', '33.40'], 3) })).toThrow(expect.objectContaining({ code: OPENING_ACCUMULATED_TOO_HIGH }));
    // With a month left it takes the cent.
    expect(respread({ entries: entries(['33.33', '33.33', '33.33'], 2) }).kept).toEqual(['e3 33.34']);
  });

  it('value left without an unposted month: new months after the posted ones, numbered on', () => {
    const past = entries([20, 20], 2);
    expect(() => respread({ entries: past, opening: opening(30) })).toThrow(expect.objectContaining({ code: OPENING_REMAINING_MONTHS_REQUIRED }));
    expect(() => respread({ entries: past })).toThrow(expect.objectContaining({ code: LEGACY_SCHEDULE_MISSING }));
    expect(respread({ entries: past, opening: opening(30), remainingMonths: 2 }).added).toEqual(['3 2026-03 15.00', '4 2026-04 15.00']);
    expect(respread({ entries: [], opening: opening(70, '2026-02-15'), remainingMonths: 1 }).added).toEqual(['1 2026-03 30.00']);
  });

  it('closed months behind the opening figure were rounded too: cents missing are not an amount, more is', () => {
    const year = entries(Array.from({ length: 12 }, () => '833333.33'));
    const all = { total: D(10_000_000), entries: year };
    const settled = { dropped: year.map((e) => e.id), kept: [], added: [] };
    expect(respread({ ...all, opening: opening('9999999.96', '2027-01-01') })).toEqual(settled);
    expect(() => respread({ ...all, opening: opening('9999999.87', '2027-01-01') })).toThrow(expect.objectContaining({ code: OPENING_REMAINING_MONTHS_REQUIRED }));
    expect(() => respread({ ...all, opening: opening('10000000.01', '2027-01-01') })).toThrow(expect.objectContaining({ code: OPENING_ACCUMULATED_TOO_HIGH }));
  });

  it('refuses remainingMonths that nothing would use', () => {
    for (const accumulated of [10, 100]) {
      expect(() => respread({ opening: opening(accumulated), remainingMonths: 3 })).toThrow(expect.objectContaining({ code: CLOSED_MONTHS_NOT_APPLICABLE }));
    }
  });
});

describe('closedMonthsCharge', () => {
  it('an old 24-month schedule without a posted row: the cents above the amount to depreciate are left out', () => {
    const closed = entries(Array.from({ length: 24 }, () => '4166666.67'));
    const accumulated = closedMonthsCharge(closed, D(100_000_000), 24);
    expect(accumulated.toFixed(2)).toBe('100000000.00');
    expect(respread({ total: D(100_000_000), entries: closed, opening: { accumulated, asOf: '2028-01-01' } }))
      .toEqual({ dropped: closed.map((e) => e.id), kept: [], added: [] });
  });

  it('keeps a total below the amount left, and one too high for rounding, which is then refused', () => {
    expect(closedMonthsCharge(entries([25, 25]), D(100), 2).toFixed(2)).toBe('50.00');
    expect(closedMonthsCharge(entries([60, 60]), D(100), 2).toFixed(2)).toBe('120.00');
    // Posted months were rounded as well, so they count.
    expect(closedMonthsCharge(entries(['33.34']), D('33.32'), 1).toFixed(2)).toBe('33.34');
    expect(closedMonthsCharge(entries(['33.34']), D('33.32'), 3).toFixed(2)).toBe('33.32');
  });
});

describe('lastLinkDay', () => {
  const openYearEnds = ['2028-12-31', '2027-12-31', '2025-12-31'];
  it('is the first charge while the asset can be registered again', () => {
    expect(lastLinkDay('2026-02-01', false, openYearEnds)).toBe('2026-02-01');
  });
  it('with a month posted in a closed year: the end of the first open year from that charge on', () => {
    expect(lastLinkDay('2026-02-01', true, openYearEnds)).toBe('2027-12-31');
    expect(lastLinkDay('2025-02-01', true, openYearEnds)).toBe('2025-12-31');
    expect(lastLinkDay('2026-02-01', true, ['2025-12-31'])).toBeNull();
  });
});
