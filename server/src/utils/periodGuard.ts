// Period guard for postings and cancellations: the fiscal year must exist and be open. Every
// posting path reaches it, directly or through getOpenFiscalYear. It tells "no fiscal year" apart
// from "closed" through a stable BusinessError code, and it finds the year by business day (WIB),
// not by raw instant, so a posting late on 31 Dec or early on 1 Jan lands in the right year.

import type { FiscalYear, Prisma } from '@prisma/client';
import { BusinessError } from './errors';
import { addDays, businessDayOf, businessDayRange, businessToday, startOfBusinessDay, type InstantRange } from './businessDate';

type Tx = Prisma.TransactionClient;

export const PERIOD_CLOSED = 'PERIOD_CLOSED';
export const FISCAL_YEAR_MISSING = 'FISCAL_YEAR_MISSING';
/** The date is on or before the monthly period lock date (period_lock.lock_date). */
export const PERIOD_LOCKED = 'PERIOD_LOCKED';
/** The year was reopened, and the last day to correct it (services/reopenDeadline.ts) has passed. */
export const FY_REOPEN_DEADLINE = 'FY_REOPEN_DEADLINE';
/** The year row stayed locked by a running close or reopen past YEAR_LOCK_WAIT_MS; retry later. */
export const PERIOD_BUSY = 'PERIOD_BUSY';

/**
 * How long a posting waits for a running year close or reopen before giving up with PERIOD_BUSY.
 * A close may hold the row for up to 30 s, but most posting transactions expire after Prisma's
 * default 5 s: the wait ends first, so the client gets a coded answer instead of a timed-out
 * transaction.
 */
export const YEAR_LOCK_WAIT_MS = 3000;

/**
 * The document or journal being checked. `date` is always its own date; `fiscalYearId`, when
 * given, is the year it is booked to, and that year is checked instead of the one found by date.
 */
export type PeriodRef = { date: Date; fiscalYearId?: string };

/**
 * What is being posted or cancelled, as it reads mid-sentence in the error message.
 * A fixed set so each noun has its own entry in the i18n dictionary.
 */
export type PeriodLabel =
  | 'jurnal'
  | 'invoice'
  | 'pembayaran'
  | 'uang muka'
  | 'uang jaminan'
  | 'penyusutan'
  | 'retur'
  | 'mutasi stok'
  | 'surat jalan'
  | 'produksi'
  | 'stok opname'
  | 'transfer stok'
  | 'penerimaan barang'
  | 'dokumen';

const MS_PER_DAY = 86_400_000;

/**
 * Business day (YYYY-MM-DD) of an instant. An instant at exact UTC midnight is a date-only value
 * (new Date('YYYY-MM-DD')) and keeps its UTC calendar day; a negative offset would otherwise move
 * it to the day before.
 */
export function businessDay(date: Date): string {
  if (date.getTime() % MS_PER_DAY === 0) return date.toISOString().slice(0, 10);
  return businessDayOf(date);
}

/**
 * First and last business day of a fiscal year and the half-open instant range that covers them,
 * [first day 00:00, day after the last day 00:00) in the business offset. A document stored at local
 * or UTC midnight of any day of the year falls inside it.
 */
export function fiscalYearRange(fy: Pick<FiscalYear, 'startDate' | 'endDate'>): InstantRange & { startDay: string; endDay: string } {
  const startDay = businessDay(fy.startDate);
  const endDay = businessDay(fy.endDate);
  return { startDay, endDay, gte: startOfBusinessDay(startDay), lt: startOfBusinessDay(addDays(endDay, 1)) };
}

/** Options of the period guard. */
export interface PeriodGuardOptions {
  /**
   * Skip the monthly lock date (the fiscal-year checks still apply). Only for documents without
   * a GL or stock effect, which use the fiscal year for numbering alone: quotation, sales order,
   * proforma, inquiry, purchase order, temporary delivery note, and demo data. Also the year-end
   * CLOSE journal and its cancel: the close locks the whole year itself and stays possible after the
   * deadline of a reopened year, which this skips too. And an opening balance a period.lock holder
   * posts through the lock with a reason (services/ledger/openingBalance.ts).
   */
  ignoreLock?: boolean;
}

/** The correction window of a reopened year, days as YYYY-MM-DD; all null for any other year. */
export interface ReopenWindow {
  from: string | null;
  until: string | null;
  deadline: string | null;
}

const dateColumn = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

export function reopenWindowOf(fy: Pick<FiscalYear, 'reopenedFrom' | 'reopenedUntilDay' | 'reopenDeadline'>): ReopenWindow {
  return { from: dateColumn(fy.reopenedFrom), until: dateColumn(fy.reopenedUntilDay), deadline: dateColumn(fy.reopenDeadline) };
}

/**
 * True when `day` may be posted: after the lock date, or in a reopened year inside the days it was opened
 * for. Those days decide alone: a day outside them stays shut, also one the lock date does not cover.
 */
export function passesLock(day: string, lockDate: string | null, window: ReopenWindow | null): boolean {
  if (window?.from && window.until) return day >= window.from && day <= window.until;
  return lockDate === null || day > lockDate;
}

/** `originDay`, or the first day of its year after it that may be posted; null when there is none. */
export function openDayInYear(fy: FiscalYear, originDay: string, lockDate: string | null): string | null {
  const window = reopenWindowOf(fy);
  const { endDay } = fiscalYearRange(fy);
  const candidates = [originDay, window.from, lockDate === null ? null : addDays(lockDate, 1)];
  const open = candidates.filter((d): d is string => d !== null && d >= originDay && d <= endDay && passesLock(d, lockDate, window));
  return open.sort()[0] ?? null;
}

const earlier = (a: Date, b: Date): Date => (a.getTime() <= b.getTime() ? a : b);

/**
 * Fiscal year whose [startDate, endDate] touches the business day of `date`, open or closed.
 * Fiscal-year bounds are stored at UTC or local midnight of their calendar day. Each range end
 * is the earlier of the two midnights (of this day, and of the next day), which accepts either
 * form of this day and neither form of a neighbouring day, for positive and negative offsets.
 * When an odd end time makes two years touch one day, the later year wins.
 */
async function findFiscalYearForDate(tx: Tx, date: Date): Promise<FiscalYear | null> {
  const day = businessDay(date);
  const local = businessDayRange(day);
  const utcStart = new Date(`${day}T00:00:00.000Z`);
  const utcNext = new Date(utcStart.getTime() + MS_PER_DAY);
  return tx.fiscalYear.findFirst({
    where: { startDate: { lt: earlier(local.lt, utcNext) }, endDate: { gte: earlier(local.gte, utcStart) } },
    orderBy: { startDate: 'desc' },
  });
}

/** Read-only lookup of the fiscal year (open or closed) holding the business day of `date`; no row lock. */
export function fiscalYearOn(db: Tx, date: Date): Promise<FiscalYear | null> {
  return findFiscalYearForDate(db, date);
}

/**
 * Postgres lock_not_available (55P03), raised when a lock wait outlasts lock_timeout. Through the
 * pg driver adapter a raw query fails with P2010 and the SQLSTATE in meta.driverAdapterError.
 */
export function isLockTimeout(err: unknown): boolean {
  const e = err as { meta?: { code?: unknown; driverAdapterError?: { cause?: { code?: unknown } } } } | null;
  return e?.meta?.driverAdapterError?.cause?.code === '55P03' || e?.meta?.code === '55P03';
}

interface LockedYear {
  isClosed: boolean;
  window: ReopenWindow;
}

interface LockedYearRow {
  is_closed: boolean;
  reopened_from?: string | null;
  reopened_until_day?: string | null;
  reopen_deadline?: string | null;
}

/**
 * Share-locks the fiscal-year row until the transaction ends and returns its committed state
 * (null when the row is gone). Year close and reopen take FOR UPDATE on the same row, so a
 * posting or cancel either finishes before the close sums the year, or waits and sees it closed.
 * The wait is bounded by YEAR_LOCK_WAIT_MS (PERIOD_BUSY past it, and the transaction is then
 * aborted); the caller's lock_timeout is put back for the rest of the transaction.
 */
async function lockFiscalYearRow(tx: Tx, fy: FiscalYear, label: PeriodLabel): Promise<LockedYear | null> {
  const before = await tx.$queryRaw<{ lock_timeout?: string }[]>`SELECT current_setting('lock_timeout') AS lock_timeout`;
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${YEAR_LOCK_WAIT_MS}ms`}, true)`;
  let rows: LockedYearRow[];
  try {
    rows = await tx.$queryRaw<LockedYearRow[]>`
      SELECT is_closed, reopened_from::text AS reopened_from, reopened_until_day::text AS reopened_until_day, reopen_deadline::text AS reopen_deadline
        FROM fiscal_years WHERE id = ${fy.id} FOR SHARE`;
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    throw new BusinessError(
      `Tahun buku ${fy.name} sedang ditutup atau dibuka kembali; ${label} belum bisa diproses. Coba lagi beberapa saat lagi.`,
      PERIOD_BUSY,
    );
  }
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${before[0]?.lock_timeout ?? '0'}, true)`;
  const row = rows[0];
  if (!row) return null;
  return {
    isClosed: row.is_closed,
    window: { from: row.reopened_from ?? null, until: row.reopened_until_day ?? null, deadline: row.reopen_deadline ?? null },
  };
}

/** The year with the state read under the row lock, which a reopen just before it may have changed. */
function withLocked(fy: FiscalYear, { isClosed, window }: LockedYear): FiscalYear {
  if (window.from === null && !fy.reopenedFrom) return { ...fy, isClosed };
  const dateOf = (day: string | null): Date | null => (day === null ? null : new Date(`${day}T00:00:00.000Z`));
  return { ...fy, isClosed, reopenedFrom: dateOf(window.from), reopenedUntilDay: dateOf(window.until), reopenDeadline: dateOf(window.deadline) };
}

/**
 * The period lock date (YYYY-MM-DD), or null when none is set. Share-locks the single
 * period_lock row until the transaction ends: PUT /period-lock takes FOR UPDATE on it, so moving
 * the lock waits for running postings, and a posting that starts later sees the new date.
 */
export async function readLockDate(tx: Tx): Promise<string | null> {
  const rows = await tx.$queryRaw<{ lock_date: string | null }[]>`SELECT lock_date::text AS lock_date FROM period_lock WHERE id = 1 FOR SHARE`;
  return rows[0]?.lock_date ?? null;
}

/** PERIOD_LOCKED for a day the reopened year was not opened for. */
export const outsideWindowError = (yearName: string, window: ReopenWindow, day: string, label: PeriodLabel): BusinessError => new BusinessError(
  `Tahun buku ${yearName} dibuka untuk koreksi hanya ${window.from} s.d. ${window.until}; ${label} bertanggal ${day} tidak bisa diposting, diubah, atau dibatalkan. Bila harinya kurang, tutup lagi tahun buku itu, lalu Super Admin membukanya dengan hari yang sesuai.`,
  PERIOD_LOCKED,
);

/** The window that decides about `day`; none for a day outside `fy` (a stale stored year id), which the lock date judges alone. */
const windowOn = (fy: FiscalYear, day: string): ReopenWindow | null => {
  if (!fy.reopenedFrom) return null;
  const { startDay, endDay } = fiscalYearRange(fy);
  return day >= startDay && day <= endDay ? reopenWindowOf(fy) : null;
};

/** Throws PERIOD_LOCKED for a day a reopened year was not opened for, or one on or before the lock date. */
async function assertNotLocked(tx: Tx, day: string, label: PeriodLabel, fy: FiscalYear): Promise<void> {
  const lockDate = await readLockDate(tx);
  const window = windowOn(fy, day);
  if (passesLock(day, lockDate, window)) return;
  if (window) throw outsideWindowError(fy.name, window, day, label);
  throw new BusinessError(
    `Periode s.d. ${lockDate} sudah dikunci; ${label} bertanggal ${day} tidak bisa diposting, diubah, atau dibatalkan. Minta pemegang hak Kunci Periode memundurkan kunci.`,
    PERIOD_LOCKED,
  );
}

/** Throws FY_REOPEN_DEADLINE when the reopened year may no longer be corrected. Closing it again is still possible. */
export function assertReopenRunning(fy: Pick<FiscalYear, 'name'>, window: ReopenWindow, today = businessToday()): void {
  if (window.deadline === null || today <= window.deadline) return;
  throw new BusinessError(
    `Tahun buku ${fy.name} dibuka untuk koreksi s.d. ${window.deadline} dan batas itu sudah lewat. Tutup kembali tahun buku ini; koreksi berikutnya dicatat di tahun berjalan.`,
    FY_REOPEN_DEADLINE,
  );
}

/**
 * The first business day (YYYY-MM-DD) on or after `day` that lies in an open fiscal year: `day`
 * itself, or the start of the next open fiscal year when its year is closed or missing. A year
 * reopened for corrections counts as closed: only a person corrects in it. Looks at fiscal years only, never at the lock date. Throws FISCAL_YEAR_MISSING when no open year covers or
 * follows `day`. No row lock.
 */
export async function nextOpenYearDay(tx: Tx, day: string): Promise<string> {
  const local = businessDayRange(day);
  const utcStart = new Date(`${day}T00:00:00.000Z`);
  // Same bounds as findFiscalYearForDate: the earliest open year ending on or after `day`.
  const fy = await tx.fiscalYear.findFirst({
    where: {
      isClosed: false,
      endDate: { gte: earlier(local.gte, utcStart) },
      reopenDeadline: null,
    },
    orderBy: { startDate: 'asc' },
  });
  if (!fy) {
    throw new BusinessError(
      `Tidak ada tahun buku terbuka mulai ${day}. Buat atau buka kembali tahun buku terlebih dahulu.`,
      FISCAL_YEAR_MISSING,
    );
  }
  const start = businessDay(fy.startDate);
  return start > day ? start : day;
}

/**
 * The first business day (YYYY-MM-DD) after the period lock date that lies in an open fiscal year,
 * or null when no lock is set: the day after the lock, or the start of the next open fiscal year
 * when that day's year is closed. Throws FISCAL_YEAR_MISSING when no open year covers or follows it.
 * Share-locks the lock row like the guard does. Postings that move out of a closed period take their
 * date from services/ledger/postingDay.ts, which also covers a closed year without a lock.
 */
export async function firstOpenBusinessDay(tx: Tx): Promise<string | null> {
  const lockDate = await readLockDate(tx);
  return lockDate === null ? null : nextOpenYearDay(tx, addDays(lockDate, 1));
}

/**
 * Returns the fiscal year for the reference when it exists and is open, and holds a share lock
 * on its row for the rest of the transaction (see lockFiscalYearRow). Then checks the monthly
 * lock date against the reference's business day, unless `opts.ignoreLock`. A reopened year takes only the
 * days it was opened for, whatever the lock date, until its deadline.
 * Throws BusinessError FISCAL_YEAR_MISSING when none covers it, PERIOD_CLOSED when it is closed,
 * PERIOD_BUSY when a close or reopen of that year is still running after YEAR_LOCK_WAIT_MS,
 * PERIOD_LOCKED when the date is on or before the lock date or outside those days, FY_REOPEN_DEADLINE when the year was
 * reopened and its deadline has passed.
 */
export async function assertPeriodOpen(
  tx: Tx,
  ref: PeriodRef,
  label: PeriodLabel,
  opts: PeriodGuardOptions = {},
): Promise<FiscalYear> {
  const found =
    ref.fiscalYearId !== undefined
      ? await tx.fiscalYear.findUnique({ where: { id: ref.fiscalYearId } })
      : await findFiscalYearForDate(tx, ref.date);
  const locked = found ? await lockFiscalYearRow(tx, found, label) : null;
  const fy = found && locked ? withLocked(found, locked) : null;
  if (!fy || !locked) {
    throw new BusinessError(
      `Tahun buku untuk ${label} tidak ditemukan. Buat tahun buku untuk tanggal ini terlebih dahulu.`,
      FISCAL_YEAR_MISSING,
    );
  }
  if (fy.isClosed) {
    throw new BusinessError(
      `Tahun buku ${fy.name} sudah ditutup; ${label} di periode ini tidak bisa diposting, diubah, atau dibatalkan. Buat koreksi di periode berjalan.`,
      PERIOD_CLOSED,
    );
  }
  if (!opts.ignoreLock) {
    assertReopenRunning(fy, locked.window);
    await assertNotLocked(tx, businessDay(ref.date), label, fy);
  }
  return fy;
}

/**
 * Share-locks a fiscal year as assertPeriodOpen does, whether it is open or closed: for a posting that
 * depends on the state of a year it is not dated in (the origin of a repair journal). The caller reads
 * the state after it. A missing year is skipped.
 */
export async function holdFiscalYear(tx: Tx, fiscalYearId: string, label: PeriodLabel): Promise<void> {
  const fy = await tx.fiscalYear.findUnique({ where: { id: fiscalYearId } });
  if (fy) await lockFiscalYearRow(tx, fy, label);
}

/**
 * assertPeriodOpen for every reference given: the fiscal-year check once per distinct date or
 * fiscal year, the lock date once per distinct business day. Edit and cancel paths pass the
 * document's date and its stored fiscal year: an older edit that moved the date can leave the
 * stored id stale, and journals booked to that id must stay untouched too.
 */
export async function assertPeriodsOpen(
  tx: Tx,
  refs: ReadonlyArray<PeriodRef | null | undefined>,
  label: PeriodLabel,
): Promise<void> {
  const seen = new Map<string, FiscalYear>();
  const lockChecked = new Set<string>();
  for (const ref of refs) {
    if (!ref) continue;
    const key = ref.fiscalYearId !== undefined ? `fy:${ref.fiscalYearId}` : `date:${ref.date.getTime()}`;
    const day = businessDay(ref.date);
    const known = seen.get(key);
    if (!known) {
      lockChecked.add(day);
      seen.set(key, await assertPeriodOpen(tx, ref, label));
    } else if (!lockChecked.has(day)) {
      lockChecked.add(day);
      await assertNotLocked(tx, day, label, known);
    }
  }
}

/**
 * Fiscal year for a NEW journal dated `journalDate` (revision, cancel or settlement journals):
 * always taken from the journal's own date, never from the source document's fiscal year.
 */
export function resolveJournalFiscalYear(tx: Tx, journalDate: Date): Promise<FiscalYear> {
  return assertPeriodOpen(tx, { date: journalDate }, 'jurnal');
}
