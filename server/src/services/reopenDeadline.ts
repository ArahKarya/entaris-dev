import { businessDayOf, businessMonthRange, businessYearMonth, startOfBusinessDay } from '../utils/businessDate';

const MONTHS_AFTER_YEAR_END = 4;

/**
 * The last business day (YYYY-MM-DD, WIB) on which a fiscal year ending on `endDate` may be reopened and
 * corrected: the last day of the fourth month after it, when the annual tax return is due. 30 April for a calendar year.
 */
export function reopenDeadline(endDate: Date | string): string {
  const end = typeof endDate === 'string' ? endDate : businessDayOf(endDate);
  const { year, month } = businessYearMonth(startOfBusinessDay(end));
  const months = month - 1 + MONTHS_AFTER_YEAR_END;
  return businessMonthRange(year + Math.floor(months / 12), (months % 12) + 1).lastDay;
}
