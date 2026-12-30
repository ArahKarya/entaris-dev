// Where a correction of an earlier day is posted (rules 22, 24, 26; the table in plan section 1.8).
import type { Prisma } from '@prisma/client';
import { pendingLane } from './step12Pending';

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

export async function correctionTarget(_tx: Prisma.TransactionClient, _originDay: string, _now: Date): Promise<CorrectionTarget> {
  return pendingLane('correctionTarget', 'L3');
}
