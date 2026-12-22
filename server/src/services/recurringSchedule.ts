// Schedule arithmetic of recurring templates (E8-R6, plan step 10 §2.6). Pure, over business days
// (YYYY-MM-DD): no Date, no host time zone, no "today". The schedule always moves on from the due
// day, never from the day a run happened, so a late run neither skips nor shifts a period.

import { addDays } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { RECURRING_FREQUENCY_INVALID } from '../utils/recurringRules';

const DAY_STEP: Readonly<Record<string, number>> = { daily: 1, weekly: 7 };
const MONTH_STEP: Readonly<Record<string, number>> = { monthly: 1, quarterly: 3, yearly: 12 };

const pad2 = (n: number): string => String(n).padStart(2, '0');
const dayOfMonthOf = (day: string): number => Number(day.slice(8, 10));

function lastDayOfMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/** Monthly, quarterly and yearly schedules keep an anchor day of month; daily and weekly ones do not. */
export function hasAnchorDay(frequency: string): boolean {
  return frequency in MONTH_STEP;
}

/**
 * The due day after `day`. Month-based schedules add months to (year, month) and take the anchor
 * day capped at that month's last day, so 31 January is followed by 28 February and then 31 March.
 * Without an anchor the day of `day` itself is used.
 */
export function nextOccurrence(frequency: string, day: string, anchorDay?: number | null): string {
  if (frequency in DAY_STEP) return addDays(day, DAY_STEP[frequency]);
  if (!hasAnchorDay(frequency)) {
    throw new BusinessError(`Frekuensi template "${frequency}" tidak dikenal; perbaiki template.`, RECURRING_FREQUENCY_INVALID);
  }
  const [year, month] = day.split('-').map(Number);
  const months = year * 12 + (month - 1) + MONTH_STEP[frequency];
  const nextYear = Math.floor(months / 12);
  const nextMonth = (months % 12) + 1;
  const nextDay = Math.min(anchorDay ?? dayOfMonthOf(day), lastDayOfMonth(nextYear, nextMonth));
  return `${nextYear}-${pad2(nextMonth)}-${pad2(nextDay)}`;
}

export interface AnchorInput {
  frequency: string;
  /** The template's next due day as it will be stored. */
  nextRunDay: string;
  /** dayOfMonth as sent: undefined = not sent, null = cleared. */
  dayOfMonth?: number | null;
  /** The stored template on an update; absent on create. */
  previous?: { frequency: string; nextRunDay: string; dayOfMonth: number | null };
}

/**
 * The anchor day (day_of_month) to store with a template. Monthly and quarterly: the day sent, else
 * the stored one, else the day of the next run. Yearly has no such field on the form: the day of the
 * next run, re-read when the date or the frequency changes, so an edit made while a 29 February
 * template is due on 28 February does not lose the 29. Daily and weekly do not use it.
 */
export function anchorDayToStore({ frequency, nextRunDay, dayOfMonth, previous }: AnchorInput): number | null {
  const stored = previous?.dayOfMonth ?? null;
  if (!hasAnchorDay(frequency)) return dayOfMonth === undefined ? stored : dayOfMonth;
  const fromDate = dayOfMonthOf(nextRunDay);
  if (frequency === 'yearly') {
    const unchanged = previous?.frequency === 'yearly' && previous.nextRunDay === nextRunDay;
    return unchanged && stored !== null ? stored : fromDate;
  }
  return (dayOfMonth === undefined ? stored : dayOfMonth) ?? fromDate;
}
