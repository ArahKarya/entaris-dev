// Which months the month-end accrual covers and which of their days can still be posted (plan section 1.4).
import type { Prisma } from '@prisma/client';
import { addDays, businessMonthRange, businessToday, monthKeys, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import {
  FISCAL_YEAR_MISSING, fiscalYearOn, fiscalYearRange, holdFiscalYear, nextOpenYearDay, passesLock, readLockDate, reopenWindowOf,
} from '../../utils/periodGuard';

type Tx = Prisma.TransactionClient;

export interface AccrualScope {
  /** First month accrued (YYYY-MM). */
  firstMonth: string;
  /** First day of the fiscal year that month is in: notes delivered before it are never accrued. */
  notesFrom: string;
}

/** YYYY-MM of a day. */
export const monthOf = (day: string): string => day.slice(0, 7);

export function monthEnd(month: string): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  return businessMonthRange(year, m).lastDay;
}

/** null while the accrual is off (company_settings.delivery_accrual_from is empty). */
export async function accrualScope(tx: Tx): Promise<AccrualScope | null> {
  const settings = await tx.companySettings.findFirst({ where: { slug: 'default' }, select: { deliveryAccrualFrom: true } });
  if (!settings?.deliveryAccrualFrom) return null;
  const from = settings.deliveryAccrualFrom.toISOString().slice(0, 10);
  const year = await fiscalYearOn(tx, startOfBusinessDay(from));
  return { firstMonth: monthOf(from), notesFrom: year ? fiscalYearRange(year).startDay : from };
}

/** The accrued months that are over and whose last day is on or after `fromDay`, oldest first, up to `untilDay`. */
export function endedMonths(scope: AccrualScope, fromDay: string, untilDay: string = addDays(businessToday(), -1)): string[] {
  const first = monthOf(fromDay) > scope.firstMonth ? monthOf(fromDay) : scope.firstMonth;
  if (`${first}-01` > untilDay) return [];
  return monthKeys(`${first}-01`, untilDay).filter((month) => monthEnd(month) <= untilDay && monthEnd(month) < businessToday());
}

/**
 * Whether `day` can be posted now. A reopened year takes only a person's document (`byPerson`), and only on the
 * days it was opened for.
 */
export async function dayIsOpen(tx: Tx, day: string, byPerson: boolean): Promise<boolean> {
  const year = await fiscalYearOn(tx, startOfBusinessDay(day));
  if (!year || year.isClosed) return false;
  const window = reopenWindowOf(year);
  if (window.from !== null && !byPerson) return false;
  if (window.deadline !== null && businessToday() > window.deadline) return false;
  return passesLock(day, await readLockDate(tx), window.from === null ? null : window);
}

/** Share-locks the years of the days, so their state cannot change before the accrual is posted. */
export async function holdYears(tx: Tx, days: readonly string[]): Promise<void> {
  const ids = new Set<string>();
  for (const day of days) {
    const year = await fiscalYearOn(tx, startOfBusinessDay(day));
    if (year) ids.add(year.id);
  }
  for (const id of [...ids].sort()) await holdFiscalYear(tx, id, 'jurnal');
}

/**
 * The day the reversal of `month` gets: the 1st of the next month, or the first open day after it when that day is
 * shut. null when no open year holds it.
 */
export async function reversalDayOf(tx: Tx, month: string, byPerson: boolean): Promise<{ day: string; moved: boolean } | null> {
  const first = addDays(monthEnd(month), 1);
  if (!(await fiscalYearOn(tx, startOfBusinessDay(first)))) return null;
  if (await dayIsOpen(tx, first, byPerson)) return { day: first, moved: false };
  const lockDate = await readLockDate(tx);
  try {
    return { day: await nextOpenYearDay(tx, lockDate !== null && lockDate >= first ? addDays(lockDate, 1) : first), moved: true };
  } catch (error) {
    if (error instanceof BusinessError && error.code === FISCAL_YEAR_MISSING) return null;
    throw error;
  }
}
