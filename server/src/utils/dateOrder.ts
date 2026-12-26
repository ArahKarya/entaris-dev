/**
 * The order two dates of one record must have, on calendar days: a due date is not before the document,
 * an expected delivery not before the order, the end of a policy not before its start. The same day is
 * fine, and so is any date that is only unusual (old documents are entered late): the forms ask about
 * those, the server takes them.
 */
import type { z } from 'zod';
import { BusinessError } from './errors';

/** Error code (400): the second date lies before the first. */
export const DATE_ORDER_INVALID = 'DATE_ORDER_INVALID';

export const DATE_ORDER_MESSAGES = {
  invoiceDue: 'Tanggal jatuh tempo tidak boleh sebelum tanggal Invoice.',
  orderDelivery: 'Tanggal kirim yang diharapkan tidak boleh sebelum tanggal PO.',
  salesOrderDelivery: 'Tanggal rencana kirim tidak boleh sebelum tanggal Sales Order.',
  insurancePeriod: 'Tanggal berakhir asuransi tidak boleh sebelum tanggal mulai.',
} as const;
export type DateOrderRule = keyof typeof DATE_ORDER_MESSAGES;

type Day = string | Date | null | undefined;

/** YYYY-MM-DD of an ISO date (with or without a time) or a stored one; null when it is no date. */
function dayOf(value: Day): string | null {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : date.toISOString().slice(0, 10);
}

/** The same calendar day, or both no date. */
export const sameDay = (a: Day, b: Day): boolean => dayOf(a) === dayOf(b);

/** True when both are dates and `later` lies on an earlier day than `first`. */
export function isWrongOrder(first: Day, later: Day): boolean {
  const [a, b] = [dayOf(first), dayOf(later)];
  return a !== null && b !== null && b < a;
}

/** Throws DATE_ORDER_INVALID when `later` lies before `first`. */
export function assertDateOrder(rule: DateOrderRule, first: Day, later: Day): void {
  if (isWrongOrder(first, later)) throw new BusinessError(DATE_ORDER_MESSAGES[rule], DATE_ORDER_INVALID);
}

/** The rule as a zod refinement: `.superRefine(dateOrder('orderDelivery', 'date', 'expectedDeliveryDate'))`. */
export function dateOrder<A extends string, B extends string>(rule: DateOrderRule, first: A, later: B) {
  return (data: { [K in A | B]?: string | null }, ctx: z.RefinementCtx): void => {
    if (isWrongOrder(data[first], data[later])) ctx.addIssue({ code: 'custom', message: DATE_ORDER_MESSAGES[rule], path: [later] });
  };
}
