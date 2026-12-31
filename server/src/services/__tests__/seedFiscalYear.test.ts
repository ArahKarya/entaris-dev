import { describe, expect, it, vi } from 'vitest';
import { businessDayOf, calendarYearOf, seedFiscalYears } from '../../../prisma/seedFiscalYear';

type Year = { name: string; startDate: Date; endDate: Date };
function fakeDb(initial: Year[] = []) {
  const years = [...initial];
  return {
    years,
    fiscalYear: {
      upsert: vi.fn(async ({ where, create }: { where: { name: string }; create: Year }) => {
        if (!years.some((y) => y.name === where.name)) years.push(create);
      }),
      findMany: vi.fn(async () => years.map(({ startDate, endDate }) => ({ startDate, endDate }))),
    },
  };
}

describe('fiscal years of the seed (screen check M7)', () => {
  it('reads today in WIB', () => {
    expect(businessDayOf(new Date('2026-12-31T17:30:00.000Z'))).toBe('2027-01-01');
    expect(calendarYearOf('2027-01-01')).toEqual({ name: '2027', startDate: '2027-01-01', endDate: '2027-12-31' });
  });

  it('a new installation on 1 January 2027 gets 2026 and 2027', async () => {
    const db = fakeDb();
    expect(await seedFiscalYears(db as never, new Date('2026-12-31T17:30:00.000Z'))).toEqual(['2026', '2027']);
    expect(db.years.map((y) => [y.name, y.startDate.toISOString().slice(0, 10), y.endDate.toISOString().slice(0, 10)]))
      .toEqual([['2026', '2026-01-01', '2026-12-31'], ['2027', '2027-01-01', '2027-12-31']]);
  });

  it('adds nothing while a year holds today, also one with another name', async () => {
    expect(await seedFiscalYears(fakeDb() as never, new Date('2026-06-01T00:00:00.000Z'))).toEqual(['2026']);
    const db = fakeDb([{ name: 'FY 2027', startDate: new Date('2027-01-01'), endDate: new Date('2027-12-31') }]);
    expect(await seedFiscalYears(db as never, new Date('2027-03-01T00:00:00.000Z'))).toEqual(['2026']);
    expect(db.years.map((y) => y.name)).toEqual(['FY 2027', '2026']);
  });
});
