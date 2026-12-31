// Reopening a closed fiscal year for corrections (rule 22): by a Super Admin, with a reason, up to the
// deadline of services/reopenDeadline.ts. The lock date does not move: only the days the year was opened for
// can be posted, whatever the lock date (utils/periodGuard.ts), until the year closes again.
//
// A year that has not ended yet was closed by mistake. It opens again as it was before the close: no chosen
// days and no deadline, so the daily work and the automatic journals go on under the lock date.

import type { FiscalYear, Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import { businessToday } from '../utils/businessDate';
import { cancelTrail } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { voidJournalInTx } from '../utils/journalCancel';
import { FY_REOPEN_DEADLINE, fiscalYearRange } from '../utils/periodGuard';
import { closeJournalPredicate } from './ledger/closeJournals';
import { reopenDeadline } from './reopenDeadline';

type Tx = Prisma.TransactionClient;

/** Error code: a reopen while a later fiscal year is still closed. */
export const FY_LATER_CLOSED = 'FY_LATER_CLOSED';
/** Error code: the days to open are not in the year, or in the wrong order. */
export const FY_REOPEN_WINDOW = 'FY_REOPEN_WINDOW';

export interface ReopenYearInput {
  fiscalYearId: string;
  userId: string;
  reason: string;
  /** Days (YYYY-MM-DD) of the year to open; left out, its first and last day. Not for a running year. */
  fromDay?: string;
  untilDay?: string;
  now?: Date;
}

/** The last day (YYYY-MM-DD) on which the year may be reopened and corrected. */
export const lastReopenDay = (fy: Pick<FiscalYear, 'startDate' | 'endDate'>): string => reopenDeadline(fiscalYearRange(fy).endDay);

const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/**
 * A reopen finds no active CLOSE journal: right for a year closed at zero profit, but a year whose
 * last close recorded a profit lost its CLOSE some other way (deleted before reopen kept it). Logged
 * for the accountant, not refused.
 */
async function warnIfCloseJournalMissing(tx: Tx, year: { id: string; name: string }): Promise<void> {
  const lastClose = await tx.fiscalYearEvent.findFirst({
    where: { fiscalYearId: year.id, action: 'close' },
    orderBy: { createdAt: 'desc' },
    select: { profit: true },
  });
  if (lastClose?.profit && !lastClose.profit.isZero()) {
    logger.warn(
      { fiscalYearId: year.id, fiscalYear: year.name, profit: lastClose.profit.toString() },
      'Reopen: no active CLOSE journal although the last close recorded a profit',
    );
  }
}

/**
 * Share-locks every later year, so a close of one of them waits for this reopen (or this reopen waits
 * for it and then sees it closed): an open year never sits before a closed one.
 */
async function assertLaterYearsOpen(tx: Tx, year: FiscalYear): Promise<void> {
  const later = await tx.$queryRaw<{ name: string; is_closed: boolean }[]>`
    SELECT name, is_closed FROM fiscal_years WHERE start_date > ${year.endDate} ORDER BY start_date FOR SHARE`;
  const closed = later.find((y) => y.is_closed);
  if (!closed) return;
  throw new BusinessError(
    `Tahun buku ${closed.name} sesudahnya sudah ditutup. Buka kembali ${closed.name} dulu, lalu buka tahun buku ${year.name}.`,
    FY_LATER_CLOSED,
  );
}

function assertBeforeDeadline(year: FiscalYear, today: string): string {
  const deadline = lastReopenDay(year);
  if (today <= deadline) return deadline;
  throw new BusinessError(
    `Batas membuka kembali tahun buku ${year.name} adalah ${deadline} dan sudah lewat. Catat koreksinya di tahun berjalan ke akun Laba Ditahan.`,
    FY_REOPEN_DEADLINE,
  );
}

type WindowData = Pick<FiscalYear, 'reopenedFrom' | 'reopenedUntilDay' | 'reopenDeadline'>;

function windowOf(year: FiscalYear, input: ReopenYearInput, today: string, deadline: string): WindowData {
  const { startDay, endDay } = fiscalYearRange(year);
  if (today <= endDay) {
    if (input.fromDay || input.untilDay) {
      throw new BusinessError(`Tahun buku ${year.name} masih berjalan, jadi dibuka kembali seluruhnya. Kosongkan hari yang dibuka.`, FY_REOPEN_WINDOW);
    }
    return { reopenedFrom: null, reopenedUntilDay: null, reopenDeadline: null };
  }
  const from = input.fromDay ?? startDay;
  const until = input.untilDay ?? endDay;
  if (from < startDay || until > endDay || from > until) {
    throw new BusinessError(`Hari yang dibuka harus di dalam tahun buku ${year.name} (${startDay} s.d. ${endDay}) dan berurutan.`, FY_REOPEN_WINDOW);
  }
  return { reopenedFrom: dateOf(from), reopenedUntilDay: dateOf(until), reopenDeadline: dateOf(deadline) };
}

/** Cancels the active CLOSE journals (kept, with the reason); those of earlier reopens stay as they are. */
async function voidCloseJournals(tx: Tx, year: FiscalYear, userId: string, reason: string): Promise<string | null> {
  const journals = await tx.journalEntry.findMany({
    where: { ...closeJournalPredicate(year), status: 'Submitted' },
    include: { items: true },
    orderBy: { createdAt: 'asc' },
  });
  const trail = cancelTrail(userId, reason);
  // The CLOSE journal sits on the year's last day, which the lock covers and the chosen days may leave out.
  for (const journal of journals) await voidJournalInTx(tx, journal, 'jurnal', trail, { ignoreLock: true });
  if (journals.length === 0) await warnIfCloseJournalMissing(tx, year);
  return journals[0]?.id ?? null;
}

/** Reopens a closed year. Stored account balances do not change except through the cancelled CLOSE journal. */
export async function reopenFiscalYearInTx(tx: Tx, input: ReopenYearInput): Promise<FiscalYear> {
  // Same row lock as the close.
  await tx.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${input.fiscalYearId} FOR UPDATE`;
  const year = await tx.fiscalYear.findUnique({ where: { id: input.fiscalYearId } });
  if (!year) throw new BusinessError('Tahun buku tidak ditemukan.');
  if (!year.isClosed) throw new BusinessError('Tahun buku belum ditutup.');
  const today = businessToday(input.now);
  const window = windowOf(year, input, today, assertBeforeDeadline(year, today));
  await assertLaterYearsOpen(tx, year);

  // Open the year first: voidJournalInTx checks the journal's own year (PERIOD_CLOSED otherwise).
  const reopened = await tx.fiscalYear.update({
    where: { id: year.id },
    data: { isClosed: false, closedAt: null, closedBy: null, ...window },
  });
  const closeJournalId = await voidCloseJournals(tx, year, input.userId, input.reason);
  await tx.fiscalYearEvent.create({
    data: { fiscalYearId: year.id, action: 'reopen', userId: input.userId, reason: input.reason, closeJournalId },
  });
  return reopened;
}

/** The profit of the close before the last reopen; null for a first close. */
export async function profitBeforeReopen(tx: Tx, fiscalYearId: string): Promise<Prisma.Decimal | null> {
  const last = await tx.fiscalYearEvent.findFirst({
    where: { fiscalYearId, action: 'close' },
    orderBy: { createdAt: 'desc' },
    select: { profit: true },
  });
  return last?.profit ?? null;
}
