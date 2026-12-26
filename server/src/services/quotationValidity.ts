/**
 * A quotation is valid through the whole of its last day. `validUntil` is stored as a date (midnight
 * UTC), so comparing it with the current time ends the offer at 07:00 WIB of that day.
 */
import { businessToday, startOfBusinessDay } from '../utils/businessDate';

/** The start of today in the business time zone: a `validUntil` from here on is still valid. */
export function validUntilFloor(now: Date = new Date()): Date {
  return startOfBusinessDay(businessToday(now));
}

export function isPastValidUntil(validUntil: Date, now: Date = new Date()): boolean {
  return validUntil < validUntilFloor(now);
}
