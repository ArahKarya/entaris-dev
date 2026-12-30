// Posting day of a journal whose own day may sit in a locked or closed period (recurring journals,
// settlements, reimbursements, depreciation). The only place that works out "the first day of the
// open period": callers never compute it themselves. A journal that moves keeps its origin day in
// the narration (movedNarration) and in its sourceKey, so a repeat run finds the same journal. The
// posting still goes through assertPeriodOpen. Such a journal never lands in a year that was
// reopened for corrections.

import type { Prisma } from '@prisma/client';
import { businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import {
  FISCAL_YEAR_MISSING, PERIOD_CLOSED, PERIOD_LOCKED, firstOpenBusinessDay, fiscalYearOn, fiscalYearRange, nextOpenYearDay,
} from '../../utils/periodGuard';

type Tx = Prisma.TransactionClient;

export interface PostingDay {
  /** Business day (YYYY-MM-DD) to date the journal. */
  day: string;
  moved: boolean;
  /** The day the journal belongs to; sourceKeys use this one, moved or not. */
  originDay: string;
  /** Why it moved: the origin's year is closed (or missing, see PostingDayOptions), or the year is open but the day is locked. */
  reason: typeof PERIOD_LOCKED | typeof PERIOD_CLOSED | null;
  /**
   * The origin's year is still open, but the journal lands in another year (lock on 31 Dec before
   * the close). Moving the lock back would still put it in the right year, so depreciation refuses;
   * the other callers post with a warning.
   */
  crossesOpenYear: boolean;
}

export interface PostingDayOptions {
  now: Date;
  /**
   * Treat an origin day without a fiscal year like one in a closed year. Only depreciation arrears
   * pass it: their months may lie before the first fiscal year, which will never be created.
   */
  moveFromMissingYear?: boolean;
  /**
   * 'today': a journal that has to leave its closed or locked day is dated on `now`'s business day
   * instead of the first open day (reimbursements: the month in which it is approved).
   */
  moveTo?: 'today';
}

/**
 * The day to post a journal that belongs to `originDay` (YYYY-MM-DD): the origin day itself when its
 * period is open, otherwise the first day of the open period after it. A year that does not exist is
 * not skipped (it may simply not be created yet): FISCAL_YEAR_MISSING, unless `moveFromMissingYear`. A result after today's
 * business day, moved or not, is refused with PERIOD_LOCKED; assertPeriodOpen alone would accept it.
 */
export async function postingDayFor(tx: Tx, originDay: string, opts: PostingDayOptions): Promise<PostingDay> {
  const originYear = await fiscalYearOn(tx, startOfBusinessDay(originDay));
  if (!originYear && !opts.moveFromMissingYear) {
    throw new BusinessError(`Belum ada tahun buku untuk tanggal ${originDay}. Buat tahun bukunya terlebih dahulu.`, FISCAL_YEAR_MISSING);
  }
  const today = businessToday(opts.now);
  // A year reopened for corrections counts as closed: only a person corrects in it.
  const originOpen = !!originYear && !originYear.isClosed && originYear.reopenDeadline == null;
  const afterLock = await firstOpenBusinessDay(tx);
  if (originOpen && (afterLock === null || afterLock <= originDay)) {
    if (originDay > today) {
      throw new BusinessError(`Tanggal posting ${originDay} belum tiba (hari ini ${today}). Posting mulai hari itu.`, PERIOD_LOCKED);
    }
    return { day: originDay, moved: false, originDay, reason: null, crossesOpenYear: false };
  }

  // A lock in an earlier year that is still open must not pull the journal back before its own day.
  const firstOpen = afterLock !== null && afterLock > originDay ? afterLock : await nextOpenYearDay(tx, originDay);
  // Today itself may lie in a year that is closed or not created yet; then nextOpenYearDay answers a later day or throws.
  const day = opts.moveTo === 'today' && firstOpen <= today ? await nextOpenYearDay(tx, today) : firstOpen;
  if (day > today) {
    throw new BusinessError(
      `Periode tanggal ${originDay} sudah dikunci atau ditutup, dan hari pertama periode terbuka (${day}) belum tiba. Posting mulai hari itu, atau minta pemegang hak Kunci Periode memundurkan kunci.`,
      PERIOD_LOCKED,
    );
  }
  const openYear = originOpen ? originYear : null;
  return {
    day,
    moved: true,
    originDay,
    reason: openYear ? PERIOD_LOCKED : PERIOD_CLOSED,
    crossesOpenYear: openYear !== null && day > fiscalYearRange(openYear).endDay,
  };
}

/** The narration of a journal posted on `p.day`, naming the origin day when it moved. */
export function movedNarration(narration: string, p: PostingDay): string {
  return p.moved ? `${narration} (periode asal ${p.originDay})` : narration;
}
