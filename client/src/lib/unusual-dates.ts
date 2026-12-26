/**
 * Dates of a document that are possible but unusual: in the future, long ago, or a due date far away.
 * Old documents are entered late, so these are only asked about before saving (useSaveQuestions);
 * an impossible order (isBefore) is refused, by the server too.
 */
import i18n from '@/i18n';
import { formatDate } from './format';
import { todayLocal } from './date';

/** event: something that happened; past: the same, but old is normal; due: a date after `from`. */
export type DateKind = 'event' | 'past' | 'due';

export interface DateToCheck {
  /** Name of the field as the form shows it. */
  label: string;
  value: string | null | undefined;
  kind: DateKind;
  /** The date a `due` date counts from. */
  from?: string | null;
}

const isIsoDay = (value: string | null | undefined): value is string => !!value && /^\d{4}-\d{2}-\d{2}/.test(value);

/** YYYY-MM-DD shifted by whole days or years; '' when the date is empty. */
export function shiftDate(date: string, { days = 0, years = 0 }: { days?: number; years?: number }): string {
  if (!isIsoDay(date)) return '';
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y + years, m - 1, d + days)).toISOString().slice(0, 10);
}

/** True when both are dates and `date` is before `from`; the same day is fine. */
export function isBefore(date: string | null | undefined, from: string | null | undefined): boolean {
  return isIsoDay(date) && isIsoDay(from) && date.slice(0, 10) < from.slice(0, 10);
}

function questionOf({ label, value, kind, from }: DateToCheck, today: string): string | null {
  if (!isIsoDay(value)) return null;
  const day = value.slice(0, 10);
  const params = { label, date: formatDate(day) };
  if (kind === 'due') {
    return isIsoDay(from) && day > shiftDate(from, { years: 1 }) ? i18n.t('common:unusualDates.farDue', { ...params, from: formatDate(from) }) : null;
  }
  if (day > today) return i18n.t('common:unusualDates.future', { ...params, today: formatDate(today) });
  if (kind === 'event' && day < shiftDate(today, { years: -1 })) return i18n.t('common:unusualDates.longAgo', params);
  return null;
}

/** One sentence per unusual date; empty when there is nothing to ask. */
export function unusualDates(dates: readonly DateToCheck[], today = todayLocal()): string[] {
  return [...new Set(dates.map((d) => questionOf(d, today)).filter((q): q is string => q !== null))];
}
