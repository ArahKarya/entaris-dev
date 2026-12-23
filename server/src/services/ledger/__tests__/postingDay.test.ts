import { describe, it, expect } from 'vitest';
import { makeAutoTx } from '../../../__tests__/helpers/autoTx';
import { translateMessage } from '../../../i18n/translateMessage';
import { BusinessError } from '../../../utils/errors';
import { FISCAL_YEAR_MISSING, PERIOD_LOCKED } from '../../../utils/periodGuard';
import { movedNarration, postingDayFor, type PostingDay } from '../postingDay';

interface Year { name: string; isClosed: boolean; startDate: Date; endDate: Date }
const year = (y: number, isClosed = false): Year => ({
  name: String(y), isClosed, startDate: new Date(`${y}-01-01T00:00:00Z`), endDate: new Date(`${y}-12-31T00:00:00Z`),
});

interface YearQuery { where: { isClosed?: boolean; startDate?: { lt: Date }; endDate: { gte: Date } } }

/** A transaction over the given fiscal years (ascending) and lock date. */
const booksTx = (lockDate: string | null, ...years: Year[]) =>
  makeAutoTx({
    $queryRaw: () => [{ lock_date: lockDate }],
    'fiscalYear.findFirst': ({ where }: YearQuery) =>
      years.find((y) =>
        (where.isClosed === undefined || y.isClosed === where.isClosed)
        && (!where.startDate || y.startDate < where.startDate.lt)
        && y.endDate >= where.endDate.gte) ?? null,
  }).tx;

async function caught(p: Promise<unknown>): Promise<BusinessError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BusinessError) return e;
    throw e;
  }
  throw new Error('expected a BusinessError');
}

const now = new Date('2028-06-15T03:00:00Z');

describe('postingDayFor', () => {
  it('never moves before the origin day when the lock sits in an earlier year that is still open', async () => {
    const tx = booksTx('2025-11-30', year(2025), year(2026, true), year(2027));
    expect(await postingDayFor(tx, '2026-03-10', { now })).toEqual({
      day: '2027-01-01', moved: true, originDay: '2026-03-10', reason: 'PERIOD_CLOSED', crossesOpenYear: false,
    });
  });

  it('throws FISCAL_YEAR_MISSING when no open year follows the closed one', async () => {
    const e = await caught(postingDayFor(booksTx(null, year(2025), year(2026, true)), '2026-03-10', { now }));
    expect(e.code).toBe(FISCAL_YEAR_MISSING);
    expect(e.message).toBe('Tidak ada tahun buku terbuka mulai 2026-03-10. Buat atau buka kembali tahun buku terlebih dahulu.');
  });

  it('names the days in its own refusals, in Indonesian and English', async () => {
    const missing = await caught(postingDayFor(booksTx(null, year(2027)), '2026-03-10', { now }));
    expect(missing.code).toBe(FISCAL_YEAR_MISSING);
    expect(missing.message).toBe('Belum ada tahun buku untuk tanggal 2026-03-10. Buat tahun bukunya terlebih dahulu.');
    expect(translateMessage(missing.message, 'en')).toBe('There is no fiscal year for 2026-03-10 yet. Create that fiscal year first.');

    const early = await caught(postingDayFor(booksTx(null, year(2026, true), year(2027)), '2026-12-24', { now: new Date('2026-12-28T03:00:00Z') }));
    expect(early.code).toBe(PERIOD_LOCKED);
    expect(early.message).toMatch(/^Periode tanggal 2026-12-24 sudah dikunci atau ditutup, dan hari pertama periode terbuka \(2027-01-01\) belum tiba\./);
    expect(translateMessage(early.message, 'en')).toMatch(/^The period of 2026-12-24 is locked or closed, and the first day of the open period \(2027-01-01\) has not come yet\./);
  });

  it('moveFromMissingYear: a day before the first fiscal year moves like one in a closed year; one after the last does not', async () => {
    const opts = { now, moveFromMissingYear: true };
    expect(await postingDayFor(booksTx('2027-02-28', year(2027)), '2026-03-10', opts)).toEqual({
      day: '2027-03-01', moved: true, originDay: '2026-03-10', reason: 'PERIOD_CLOSED', crossesOpenYear: false,
    });
    expect((await caught(postingDayFor(booksTx(null, year(2027)), '2028-03-10', opts))).code).toBe(FISCAL_YEAR_MISSING);
  });

  it('refuses an open origin day that is still to come, with a message of its own', async () => {
    const ahead = await caught(postingDayFor(booksTx(null, year(2028)), '2028-06-16', { now }));
    expect(ahead.code).toBe(PERIOD_LOCKED);
    expect(ahead.message).toBe('Tanggal posting 2028-06-16 belum tiba (hari ini 2028-06-15). Posting mulai hari itu.');
    expect(translateMessage(ahead.message, 'en')).toBe('The posting date 2028-06-16 has not come yet (today is 2028-06-15). Post from that day onwards.');
  });
});

describe('movedNarration', () => {
  const moved: PostingDay = { day: '2027-01-01', moved: true, originDay: '2026-12-24', reason: 'PERIOD_CLOSED', crossesOpenYear: false };

  it('names the origin day only when the journal moved', () => {
    expect(movedNarration('Sewa gudang', moved)).toBe('Sewa gudang (periode asal 2026-12-24)');
    expect(movedNarration('Sewa gudang', { ...moved, day: '2026-12-24', moved: false, reason: null })).toBe('Sewa gudang');
  });
});
