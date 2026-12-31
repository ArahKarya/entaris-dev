import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lock = vi.hoisted(() => ({ date: null as Date | null }));
const books = vi.hoisted(() => ({ years: [] as { startDate: Date; endDate: Date; isClosed: boolean }[] }));
vi.mock('../../../lib/prisma', () => ({
  prisma: {
    periodLock: { findUnique: vi.fn(async () => ({ lockDate: lock.date })) },
    fiscalYear: { findMany: vi.fn(async () => books.years) },
  },
}));

import type { DemoApi } from '../api';
import { DemoSetupError, ensureFiscalYears, ensurePeriodUnlocked } from '../scenario/setup';

// Span of 90 days plus 4 days of margin for the early fixed-asset purchases: the first demo day is 10 Jul.
const today = new Date(2026, 9, 12);

describe('ensurePeriodUnlocked', () => {
  it('passes with no lock or a lock before the first demo day', async () => {
    lock.date = null;
    await expect(ensurePeriodUnlocked(today)).resolves.toBeUndefined();
    lock.date = new Date('2026-07-09T00:00:00Z');
    await expect(ensurePeriodUnlocked(today)).resolves.toBeUndefined();
  });

  it('refuses a lock on or after the first demo day, naming both dates', async () => {
    lock.date = new Date('2026-07-10T00:00:00Z');
    await expect(ensurePeriodUnlocked(today)).rejects.toThrow(DemoSetupError);
    lock.date = new Date('2026-09-30T00:00:00Z');
    await expect(ensurePeriodUnlocked(today)).rejects.toThrow(/2026-09-30.*2026-07-10/);
  });
});

describe('ensureFiscalYears', () => {
  const year = (y: number, isClosed = false) => ({ startDate: new Date(`${y}-01-01T00:00:00Z`), endDate: new Date(`${y}-12-31T00:00:00Z`), isClosed });
  const post = vi.fn(async (_actor: unknown, _path: string, body: { name: string }) => ({ status: 201, data: { id: body.name } }));
  const ensure = async (day: Date) => {
    const made: string[] = [];
    await ensureFiscalYears({ post } as unknown as DemoApi, { id: 'a', role: 'Admin' }, day, async (_table, id) => { made.push(id); });
    return made;
  };
  beforeEach(() => vi.stubEnv('TZ', 'Asia/Jakarta'));
  afterEach(() => vi.unstubAllEnvs());

  it('finds the first and the last day of a year in that year', async () => {
    books.years = [year(2026), year(2027)];
    expect(await ensure(new Date(2026, 11, 31))).toEqual([]);
    expect(await ensure(new Date(2027, 0, 1))).toEqual([]);
    expect(await ensure(new Date(2027, 1, 10))).toEqual([]);
  });

  it('makes the year that is missing, and refuses a closed one', async () => {
    books.years = [year(2026)];
    expect(await ensure(new Date(2027, 0, 1))).toEqual(['2027']);
    books.years = [year(2026, true), year(2027)];
    await expect(ensure(new Date(2027, 1, 10))).rejects.toThrow(/sudah ditutup/);
  });
});
