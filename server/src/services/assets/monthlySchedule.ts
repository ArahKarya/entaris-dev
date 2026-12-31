// The monthly straight-line schedule of a fixed asset (E8-R2, PR-10.A2): the only place that decides
// which months an asset is depreciated in and for how much. Pure calendar and Decimal arithmetic, so
// the result does not depend on the host's time zone and every month appears exactly once.

import Decimal from 'decimal.js';
import { businessMonthRange } from '../../utils/businessDate';

/**
 * fixed_assets.depreciation_start (CHECK in the migration), fixed when the asset is registered:
 *   PURCHASE_MONTH  the month of the acquisition is a full month of depreciation (owner answer 31);
 *   NEXT_MONTH      the month after it: every asset of before that rule, and purchases dated before it.
 */
export const DEPRECIATION_STARTS = ['NEXT_MONTH', 'PURCHASE_MONTH'] as const;
export type DepreciationStart = (typeof DEPRECIATION_STARTS)[number];

export interface MonthlyScheduleInput {
  /** Amount to spread: cost minus salvage (minus opening accumulated depreciation), at most 2 decimals. */
  total: Decimal;
  months: number;
  /** First depreciated month, `YYYY-MM`. */
  firstPeriod: string;
}

export interface MonthlyScheduleRow {
  /** Month number within the schedule, from 1. */
  seq: number;
  /** The 1st of the month, UTC midnight. */
  periodDate: Date;
  amount: Decimal;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** The month (`YYYY-MM`) after the one of `day` (`YYYY-MM-DD`), whatever the day of the month. */
export function monthAfter(day: string): string {
  const [year, month] = day.split('-').map(Number);
  return month === 12 ? `${year + 1}-01` : `${year}-${pad2(month + 1)}`;
}

/**
 * The rule of an asset acquired on `acquisitionDay`: PURCHASE_MONTH from the company's start date on
 * (company_settings.purchase_month_depreciation_from; null = no older rule, a new installation). The day
 * the asset is typed in does not count, so late registrations follow the assets bought next to them.
 */
export function depreciationStartOf(acquisitionDay: string, purchaseMonthFrom: string | null): DepreciationStart {
  return purchaseMonthFrom === null || acquisitionDay >= purchaseMonthFrom ? 'PURCHASE_MONTH' : 'NEXT_MONTH';
}

/** First depreciated month (`YYYY-MM`) of an asset acquired on `acquisitionDay` (`YYYY-MM-DD`). */
export function firstDepreciationPeriod(acquisitionDay: string, start: DepreciationStart): string {
  return start === 'PURCHASE_MONTH' ? acquisitionDay.slice(0, 7) : monthAfter(acquisitionDay);
}

/**
 * The day a month of depreciation belongs to in the ledger: its 1st (`periodDay`), but under
 * PURCHASE_MONTH never before `recognisedOn`, the day the register counts the asset from. The purchase month
 * of an asset bought on the 15th is dated the 15th, so register and ledger agree on the days before.
 */
export function depreciationOriginDay(periodDay: string, recognisedOn: string, start: DepreciationStart): string {
  return start === 'PURCHASE_MONTH' && recognisedOn > periodDay ? recognisedOn : periodDay;
}

/**
 * Last day the journal that carries the cost may have, given the asset's first schedule row: that row's own
 * day, or under PURCHASE_MONTH the end of its month (the row is then dated on the journal's day).
 */
export function lastCostJournalDay(firstEntryDay: string, start: DepreciationStart): string {
  if (start === 'NEXT_MONTH') return firstEntryDay;
  const [year, month] = firstEntryDay.split('-').map(Number);
  return businessMonthRange(year, month).lastDay;
}

/** First month (`YYYY-MM`) whose 1st is on or after `day`: where the schedule of an opening position starts. */
export function firstPeriodFrom(day: string): string {
  return day.endsWith('-01') ? day.slice(0, 7) : monthAfter(day);
}

/** `total` over `months` rows: rounded down to 2 decimals, the last one takes the rest, so they add up exactly. */
export function spreadAmounts(total: Decimal, months: number): Decimal[] {
  const monthly = total.div(months).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  return Array.from({ length: months }, (_, i) => (i === months - 1 ? total.minus(monthly.times(months - 1)) : monthly));
}

/**
 * One row per month from `firstPeriod`, with the amounts of spreadAmounts. Rows of 0 are left out (a journal cannot carry
 * them) and keep their number free: `seq` always tells the month. A total of 0 has no schedule.
 */
export function buildMonthlySchedule({ total, months, firstPeriod }: MonthlyScheduleInput): MonthlyScheduleRow[] {
  const period = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(firstPeriod);
  if (!period) throw new RangeError(`buildMonthlySchedule: invalid firstPeriod "${firstPeriod}"`);
  if (!Number.isInteger(months) || months < 1) throw new RangeError(`buildMonthlySchedule: invalid months ${months}`);
  if (total.isNegative() && !total.isZero()) throw new RangeError(`buildMonthlySchedule: negative total ${total.toString()}`);

  const year = Number(period[1]);
  const monthIndex = Number(period[2]) - 1;

  return spreadAmounts(total, months).map((amount, i) => ({
    seq: i + 1,
    periodDate: new Date(Date.UTC(year, monthIndex + i, 1)),
    amount,
  })).filter((row) => !row.amount.isZero());
}
