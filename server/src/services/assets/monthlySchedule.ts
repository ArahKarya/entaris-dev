// The monthly straight-line schedule of a fixed asset (E8-R2, PR-10.A2): the only place that decides
// which months an asset is depreciated in and for how much. Pure calendar and Decimal arithmetic, so
// the result does not depend on the host's time zone and every month appears exactly once.

import Decimal from 'decimal.js';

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

/**
 * First depreciated month (`YYYY-MM`) of an asset acquired on `acquisitionDay` (`YYYY-MM-DD`): the
 * month after the acquisition, whatever the day of the month.
 */
export function firstDepreciationPeriod(acquisitionDay: string): string {
  const [year, month] = acquisitionDay.split('-').map(Number);
  return month === 12 ? `${year + 1}-01` : `${year}-${pad2(month + 1)}`;
}

/** First month (`YYYY-MM`) whose 1st is on or after `day`: where the schedule of an opening position starts. */
export function firstPeriodFrom(day: string): string {
  return day.endsWith('-01') ? day.slice(0, 7) : firstDepreciationPeriod(day);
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
