// Monthly period lock: one global lock date (period_lock, single row id = 1). The period guard
// (utils/periodGuard.ts) rejects postings, edits and cancels dated on or before it with
// PERIOD_LOCKED. Moving the date is limited to the period.lock capability (route gate); moving it
// back or clearing it needs a reason, and every change is written to period_lock_logs.

import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessToday } from '../utils/businessDate';
import { ratchetBaselineInTx } from './closeBaselineRatchet';
import { assertMonthsAccrued } from './periodLockAccrual';
import { assertNoUndecidedHoldInLock } from './purchaseUpgradeHold';

/** Error code: the lock date is today or later; only past days can be locked. */
export const PERIOD_LOCK_NOT_PAST = 'PERIOD_LOCK_NOT_PAST';
/** Error code: moving the lock back (or clearing it) without a reason of at least 5 characters. */
export const PERIOD_LOCK_REASON_REQUIRED = 'PERIOD_LOCK_REASON_REQUIRED';

export { getPeriodLock, type PeriodLockLogView, type PeriodLockView } from './periodLockView';

const REASON_MIN = 5;

export interface SetPeriodLockInput {
  lockDate: string | null;
  reason?: string | null;
  userId: string;
  /** Today's business day; defaults to the WIB (APP_UTC_OFFSET) day of now. */
  today?: string;
}

export interface SetPeriodLockResult {
  lockDate: string | null;
  previousLockDate: string | null;
  /** False when the date was already the requested one (nothing is logged). */
  changed: boolean;
  logId: string | null;
}

const dateOf = (day: string | null): Date | null => (day ? new Date(`${day}T00:00:00.000Z`) : null);

/** True when `next` unlocks days that `prev` kept locked: an earlier date, or no lock at all. */
export function movesLockBack(prev: string | null, next: string | null): boolean {
  if (prev === null) return false;
  return next === null || next < prev;
}

/**
 * Sets (or clears, with null) the lock date. Takes FOR UPDATE on the lock row first, so it waits
 * for postings that already passed the guard (they hold FOR SHARE) and compares against the
 * committed date. Rejects a date on or after today (PERIOD_LOCK_NOT_PAST) and a move back or
 * clear without a reason (PERIOD_LOCK_REASON_REQUIRED). Writes one period_lock_logs row per change.
 * A move forward over a month end needs that month accrued (periodLockAccrual.ts), read again here without
 * writing, and lowers the accepted differences to what is left of them.
 */
export async function setPeriodLockInTx(tx: Prisma.TransactionClient, input: SetPeriodLockInput): Promise<SetPeriodLockResult> {
  const today = input.today ?? businessToday();
  if (input.lockDate !== null && input.lockDate >= today) {
    throw new BusinessError(
      `Tanggal kunci harus sebelum hari ini (${today}). Hanya hari yang sudah lewat yang bisa dikunci.`,
      PERIOD_LOCK_NOT_PAST,
    );
  }

  // The seed row comes from the migration; recreate it if it was removed, so FOR UPDATE has a row.
  await tx.$executeRaw`INSERT INTO period_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
  const rows = await tx.$queryRaw<{ lock_date: string | null }[]>`SELECT lock_date::text AS lock_date FROM period_lock WHERE id = 1 FOR UPDATE`;
  const previous = rows[0]?.lock_date ?? null;
  if (previous === input.lockDate) {
    return { lockDate: previous, previousLockDate: previous, changed: false, logId: null };
  }

  const reason = input.reason?.trim() || null;
  if (movesLockBack(previous, input.lockDate) && (reason === null || reason.length < REASON_MIN)) {
    throw new BusinessError(
      'Alasan wajib diisi (minimal 5 karakter) saat kunci periode dimundurkan atau dibuka.',
      PERIOD_LOCK_REASON_REQUIRED,
    );
  }

  if (input.lockDate !== null && !movesLockBack(previous, input.lockDate)) {
    await assertNoUndecidedHoldInLock(tx, previous, input.lockDate);
    await assertMonthsAccrued(tx, previous, input.lockDate);
    await ratchetBaselineInTx(tx, { endDay: input.lockDate, trigger: 'LOCK', userId: input.userId });
  }

  await tx.periodLock.update({
    where: { id: 1 },
    data: { lockDate: dateOf(input.lockDate), updatedBy: input.userId, updatedAt: new Date() },
  });
  const log = await tx.periodLockLog.create({
    data: { id: randomUUID(), oldDate: dateOf(previous), newDate: dateOf(input.lockDate), reason, userId: input.userId, createdAt: new Date() },
  });
  return { lockDate: input.lockDate, previousLockDate: previous, changed: true, logId: log.id };
}
