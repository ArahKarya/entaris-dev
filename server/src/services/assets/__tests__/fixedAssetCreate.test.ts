import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { BusinessError } from '../../../utils/errors';
import { openingOfClosedMonths } from '../fixedAssetOpening';
import type { DepreciationStart } from '../monthlySchedule';
import {
  acquisitionDayOf, assetSchedule, OPENING_ACCUMULATED_TOO_HIGH, OPENING_REMAINING_MONTHS_REQUIRED, SALVAGE_EXCEEDS_COST, type FixedAssetInput,
} from '../fixedAssetCreate';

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

describe('assetSchedule', () => {
  const input = (over: Partial<FixedAssetInput> = {}): FixedAssetInput => ({
    name: 'Mesin', category: 'Mesin', acquisitionCost: 1200, usefulLifeMonths: 12, salvageValue: 0, assetAccountId: 'a', ...over,
  });
  const opening = (accumulated: number, months: number) => ({ accumulated: new Decimal(accumulated), asOf: '2026-01-01', months });
  type Position = ReturnType<typeof opening>;
  const lines = (asset: FixedAssetInput, acquisitionDay: string, position?: Position, start: DepreciationStart = 'NEXT_MONTH') =>
    assetSchedule(asset, { acquisitionDay, start, opening: position }).map((r) => `${r.periodDate.toISOString().slice(0, 7)} ${r.amount.toFixed(2)}`);

  it('from the month its rule gives, or over what an opening position leaves', () => {
    expect(lines(input({ usefulLifeMonths: 2 }), '2025-11-30', undefined, 'PURCHASE_MONTH')).toEqual(['2025-11 600.00', '2025-12 600.00']);
    expect(lines(input({ salvageValue: 200 }), '2024-05-05', opening(900, 2), 'PURCHASE_MONTH')).toEqual(['2026-01 50.00', '2026-02 50.00']);
    expect(lines(input({ usefulLifeMonths: 2 }), '2025-11-30')).toEqual(['2025-12 600.00', '2026-01 600.00']);
    expect(lines(input({ salvageValue: 200 }), '2024-05-05', opening(900, 2))).toEqual(['2026-01 50.00', '2026-02 50.00']);
  });

  it('no rows for method none and for a fully depreciated asset', () => {
    expect(lines(input({ depreciationMethod: 'none', usefulLifeMonths: null }), '2025-11-30')).toEqual([]);
    expect(lines(input({ salvageValue: 200 }), '2024-05-05', opening(1000, 0))).toEqual([]);
  });

  it.each([
    [input({ salvageValue: 1201 }), undefined, SALVAGE_EXCEEDS_COST],
    [input({ salvageValue: 200 }), opening(1000.01, 5), OPENING_ACCUMULATED_TOO_HIGH],
    [input({ depreciationMethod: 'none' }), opening(1, 5), OPENING_ACCUMULATED_TOO_HIGH],
    [input(), opening(900, 0), OPENING_REMAINING_MONTHS_REQUIRED],
    [input({ usefulLifeMonths: null }), undefined, undefined],
  ])('refuses figures that do not add up (%#)', (asset, position, code) => {
    let error: unknown;
    try { assetSchedule(asset, { acquisitionDay: '2024-05-05', start: 'NEXT_MONTH', opening: position }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(BusinessError);
    expect((error as BusinessError).code).toBe(code);
  });

  it('closed months become an opening position from the month after them', () => {
    const closed = assetSchedule(input(), { acquisitionDay: '2025-09-10', start: 'NEXT_MONTH' }).slice(0, 3);
    const position = openingOfClosedMonths(closed, 12, {});
    expect({ ...position, accumulated: position.accumulated.toNumber() }).toEqual({ accumulated: 300, asOf: '2026-01-01', months: 9 });
    expect(openingOfClosedMonths(closed, 12, { accumulated: new Decimal(250), months: 4 })).toMatchObject({ asOf: '2026-01-01', months: 4 });
  });
});
