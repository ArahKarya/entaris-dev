// Where a correction of an earlier day is posted (rules 22, 24, 26; the table in plan section 1.8).
import type { FiscalYear, Prisma } from '@prisma/client';
import { addDays, businessToday, startOfBusinessDay } from '../utils/businessDate';
import { FISCAL_YEAR_MISSING, fiscalYearOn, fiscalYearRange, passesLock, readLockDate, reopenWindowOf } from '../utils/periodGuard';
import { reopenDeadline } from './reopenDeadline';

/** The lock covers every day the correction could take: move the lock back first. */
export const CORRECTION_LOCKED = 'CORRECTION_LOCKED';
/** The year is closed and its deadline has not passed: reopen it first. */
export const CORRECTION_REOPEN_FIRST = 'CORRECTION_REOPEN_FIRST';

export type CorrectionTarget =
  | {
    kind: 'POST';
    /** YYYY-MM-DD; a value row and its journal carry the same day. */
    day: string;
    /** ORIGIN: the normal account. RETAINED_EARNINGS: the year of origin can no longer be corrected. */
    contra: 'ORIGIN' | 'RETAINED_EARNINGS';
    /** Stored on the journal (origin_fiscal_year_id) when it lands in another year. */
    originFiscalYearId: string | null;
  }
  | { kind: 'REFUSED'; code: string; message: string };

type Tx = Prisma.TransactionClient;

const lastCorrectionDay = (fy: FiscalYear): string => reopenDeadline(fiscalYearRange(fy).endDay);

const refused = (code: string, message: string): CorrectionTarget => ({ kind: 'REFUSED', code, message });

const lockedYear = (fy: FiscalYear, lockDate: string | null): CorrectionTarget => refused(
  CORRECTION_LOCKED,
  `Periode s.d. ${lockDate} sudah dikunci dan mencakup hari koreksi di tahun buku ${fy.name}. Minta pemegang hak Kunci Periode memundurkan kunci dulu.`,
);

/** The origin day, or the first day of its year after it that the lock date leaves open; null when there is none. */
function openDayInYear(fy: FiscalYear, originDay: string, lockDate: string | null): string | null {
  const window = reopenWindowOf(fy);
  const candidates = [originDay, window.from, lockDate === null ? null : addDays(lockDate, 1)];
  const { endDay } = fiscalYearRange(fy);
  const open = candidates.filter((d): d is string => d !== null && d >= originDay && d <= endDay && passesLock(d, lockDate, window));
  return open.sort()[0] ?? null;
}

/** Against 3.2 in the oldest year still open whose own deadline has not passed. */
async function retainedEarningsTarget(tx: Tx, origin: FiscalYear | null, today: string, lockDate: string | null): Promise<CorrectionTarget> {
  const open = await tx.fiscalYear.findMany({ where: { isClosed: false }, orderBy: { startDate: 'asc' } });
  const year = open.find((fy) => lastCorrectionDay(fy) >= today && fiscalYearRange(fy).startDay <= today);
  if (!year) return refused(FISCAL_YEAR_MISSING, `Belum ada tahun buku terbuka untuk mencatat koreksi hari ini (${today}). Buat tahun bukunya terlebih dahulu.`);
  const { endDay } = fiscalYearRange(year);
  const day = endDay < today ? endDay : today;
  if (!passesLock(day, lockDate, reopenWindowOf(year))) return lockedYear(year, lockDate);
  return { kind: 'POST', day, contra: 'RETAINED_EARNINGS', originFiscalYearId: origin?.id ?? null };
}

/**
 * Where the correction of something that belongs to `originDay` (YYYY-MM-DD) goes. The lock date row is
 * share-locked; the posting still passes assertPeriodOpen. A day without a fiscal year after the first
 * one is refused with FISCAL_YEAR_MISSING: that year is still to be created.
 */
export async function correctionTarget(tx: Tx, originDay: string, now: Date): Promise<CorrectionTarget> {
  const today = businessToday(now);
  const origin = await fiscalYearOn(tx, startOfBusinessDay(originDay));
  const lockDate = await readLockDate(tx);
  if (!origin) {
    const first = await tx.fiscalYear.findFirst({ orderBy: { startDate: 'asc' } });
    if (first && originDay < fiscalYearRange(first).startDay) return retainedEarningsTarget(tx, null, today, lockDate);
    return refused(FISCAL_YEAR_MISSING, `Belum ada tahun buku untuk tanggal ${originDay}. Buat tahun bukunya terlebih dahulu.`);
  }
  if (today > lastCorrectionDay(origin)) return retainedEarningsTarget(tx, origin, today, lockDate);
  if (origin.isClosed) return refused(CORRECTION_REOPEN_FIRST, `Tahun buku ${origin.name} sudah ditutup. Buka kembali tahun ${origin.name} dulu, lalu ulangi koreksinya.`);
  const day = openDayInYear(origin, originDay, lockDate);
  return day === null ? lockedYear(origin, lockDate) : { kind: 'POST', day, contra: 'ORIGIN', originFiscalYearId: null };
}
