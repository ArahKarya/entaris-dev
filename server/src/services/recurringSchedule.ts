// Schedule arithmetic of recurring templates (E8-R6, plan step 10 §2.6). Pure, over business days
// (YYYY-MM-DD): no Date (scheduleOf turns the stored ones into days), no host time zone, no "today".
// The schedule always moves on from the due day, never from the day a run happened, so a late run
// neither skips nor shifts a period.

import type { RecurringTemplate } from '@prisma/client';
import { addDays, businessDayOf, daysBetween } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { RECURRING_FREQUENCY_INVALID } from '../utils/recurringRules';

const DAY_STEP: Readonly<Record<string, number>> = { daily: 1, weekly: 7 };
const MONTH_STEP: Readonly<Record<string, number>> = { monthly: 1, quarterly: 3, yearly: 12 };

const pad2 = (n: number): string => String(n).padStart(2, '0');
const dayOfMonthOf = (day: string): number => Number(day.slice(8, 10));

function lastDayOfMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/** The anchor day of a month, capped at the month's last day. */
function anchorDayIn(year: number, month1: number, anchorDay: number): string {
  return `${year}-${pad2(month1)}-${pad2(Math.min(anchorDay, lastDayOfMonth(year, month1)))}`;
}

/** Monthly, quarterly and yearly schedules keep an anchor day of month; daily and weekly ones do not. */
export function hasAnchorDay(frequency: string): boolean {
  return frequency in MONTH_STEP;
}

/** False for a stored frequency nextOccurrence would refuse (a row written outside the API). */
export function hasSchedule(frequency: string): boolean {
  return frequency in DAY_STEP || hasAnchorDay(frequency);
}

/**
 * The due day after `day`. Month-based schedules add months to (year, month) and take the anchor
 * day capped at that month's last day, so 31 January is followed by 28 February and then 31 March.
 * Without an anchor the day of `day` itself is used.
 */
export function nextOccurrence(frequency: string, day: string, anchorDay?: number | null): string {
  return shiftPeriods(frequency, day, 1, anchorDay);
}

/**
 * The day one period before `day`, whatever the anchor is now; the last day of a month goes back to a
 * last day. A journal keyed after it and before `day` is less than one period away from `day`.
 */
export function onePeriodBefore(frequency: string, day: string): string {
  const [year, month] = day.split('-').map(Number);
  const isMonthEnd = dayOfMonthOf(day) === lastDayOfMonth(year, month);
  return shiftPeriods(frequency, day, -1, isMonthEnd ? 31 : null);
}

function shiftPeriods(frequency: string, day: string, periods: 1 | -1, anchorDay?: number | null): string {
  if (frequency in DAY_STEP) return addDays(day, periods * DAY_STEP[frequency]);
  if (!hasAnchorDay(frequency)) {
    throw new BusinessError(`Frekuensi template "${frequency}" tidak dikenal; perbaiki template.`, RECURRING_FREQUENCY_INVALID);
  }
  const [year, month] = day.split('-').map(Number);
  const months = year * 12 + (month - 1) + periods * MONTH_STEP[frequency];
  return anchorDayIn(Math.floor(months / 12), (months % 12) + 1, anchorDay ?? dayOfMonthOf(day));
}

/** Most due days a template catches up on by itself; more wait for a confirmation (open question #8). */
const CATCH_UP_LIMITS: Readonly<Record<string, number>> = { daily: 7, weekly: 4 };
const DEFAULT_CATCH_UP_LIMIT = 3;

export function catchUpLimit(frequency: string): number {
  return CATCH_UP_LIMITS[frequency] ?? DEFAULT_CATCH_UP_LIMIT;
}

/** A template's schedule as business days. */
export interface DueSchedule {
  frequency: string;
  /** The next due day. */
  nextDay: string;
  anchorDay: number | null;
  /** Last day a due day may fall on; null = no end. */
  endDay: string | null;
}

export function scheduleOf(t: Pick<RecurringTemplate, 'frequency' | 'nextRunDate' | 'dayOfMonth' | 'endDate'>): DueSchedule {
  return {
    frequency: t.frequency,
    nextDay: businessDayOf(t.nextRunDate),
    anchorDay: t.dayOfMonth,
    endDay: t.endDate ? t.endDate.toISOString().slice(0, 10) : null, // a DATE column: UTC midnight
  };
}

/** The due days from the next one up to `until`, the end date included. */
export function dueDaysThrough(s: DueSchedule, until: string): string[] {
  const last = s.endDay !== null && s.endDay < until ? s.endDay : until;
  const days: string[] = [];
  for (let day = s.nextDay; day <= last; day = nextOccurrence(s.frequency, day, s.anchorDay)) days.push(day);
  return days;
}

/** The next `count` due days of the schedule; `ends` = no due day follows them (the end date is reached). */
export function upcomingDueDays(s: DueSchedule, count: number): { dueDays: string[]; ends: boolean } {
  const dueDays: string[] = [];
  let day = s.nextDay;
  while (dueDays.length < count && (s.endDay === null || day <= s.endDay)) {
    dueDays.push(day);
    day = nextOccurrence(s.frequency, day, s.anchorDay);
  }
  return { dueDays, ends: s.endDay !== null && day > s.endDay };
}

/** Whether `day` is a due day of the schedule, counted back or forward from its next one. */
export function isOccurrence(s: DueSchedule, day: string): boolean {
  if (s.frequency in DAY_STEP) return daysBetween(day, s.nextDay) % DAY_STEP[s.frequency] === 0;
  if (!hasAnchorDay(s.frequency)) return false;
  const [year, month] = day.split('-').map(Number);
  const [nextYear, nextMonth] = s.nextDay.split('-').map(Number);
  const months = (nextYear - year) * 12 + (nextMonth - month);
  return months % MONTH_STEP[s.frequency] === 0 && day === anchorDayIn(year, month, s.anchorDay ?? dayOfMonthOf(s.nextDay));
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
