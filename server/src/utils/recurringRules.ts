// Save-time rules of recurring templates (E7-R5). Pure: no database. The route runs these before a
// template is written, so a template that could never post is refused when it is saved instead of
// failing silently on its due date. Journal lines go through the one line validator.

import { BusinessError } from './errors';
import { businessDateValue, businessDayOf, businessToday, parseDateParam } from './businessDate';
import { journalLineIssueMessage, validateJournalLines } from './journalLineRules';

export const RECURRING_DATE_INVALID = 'RECURRING_DATE_INVALID';
export const RECURRING_DATE_PAST = 'RECURRING_DATE_PAST';
export const RECURRING_DATE_BEFORE_LAST_RUN = 'RECURRING_DATE_BEFORE_LAST_RUN';
export const RECURRING_TYPE_MISMATCH = 'RECURRING_TYPE_MISMATCH';
/** Run of a template whose type has no automatic execution (only 'journal' posts). */
export const RECURRING_TYPE_UNSUPPORTED = 'RECURRING_TYPE_UNSUPPORTED';
/** Stored frequency outside the save-time list (a row written outside the API). */
export const RECURRING_FREQUENCY_INVALID = 'RECURRING_FREQUENCY_INVALID';
export const RECURRING_PARTY_NOT_ALLOWED = 'PARTY_NOT_ALLOWED';
/** Manual run of a due day that already has an active journal of the template (200, nothing posted). */
export const RECURRING_ALREADY_RAN = 'RECURRING_ALREADY_RAN';
/** Manual run before the template's next due day (400, nothing posted or recorded). */
export const RECURRING_NOT_DUE = 'RECURRING_NOT_DUE';
/** Due run: more due days waiting than a template catches up on by itself; Finance confirms them (catch-up). */
export const RECURRING_BACKLOG = 'RECURRING_BACKLOG';
/** occurrenceDate that is no past due day of the template. */
export const RECURRING_OCCURRENCE_INVALID = 'RECURRING_OCCURRENCE_INVALID';
/** occurrenceDate less than one period away from an active journal that may have covered it (409 until confirmDoubtful). */
export const RECURRING_OCCURRENCE_DOUBTFUL = 'RECURRING_OCCURRENCE_DOUBTFUL';
/** Manual run of a template whose next due day is after its end date. */
export const RECURRING_ENDED = 'RECURRING_ENDED';
/** An active template must have a due day on or before its end date. */
export const RECURRING_END_BEFORE_NEXT = 'RECURRING_END_BEFORE_NEXT';
/** Catch-up of a template that is switched off. */
export const RECURRING_INACTIVE = 'RECURRING_INACTIVE';

export interface NextRunDateInput {
  /** YYYY-MM-DD as sent by the client. */
  nextRunDate: string;
  now?: Date;
  /**
   * Latest due day that already has an active journal (lastPostedDueDay). The next run must be after it,
   * so a posted period is never queued again. Not the day of the last run: a late run posts an older due day.
   */
  lastPostedDay?: string | null;
  /** Stored next run; sending it back unchanged (an edit that leaves the date alone) is always accepted. */
  previousNextRunDate?: Date | null;
}

export type NextRunDateResult =
  | { ok: true; date: Date }
  | { ok: false; code: string; message: string };

/** YYYY-MM-DD of a day that exists, else null. */
export function calendarDay(value: string): string | null {
  const parsed = parseDateParam(value);
  // parseDateParam lets a day that does not exist roll over (2026-02-30 -> 2 March); compare the round trip.
  return parsed && new Date(`${parsed}T00:00:00.000Z`).toISOString().slice(0, 10) === parsed ? parsed : null;
}

/** calendarDay of an input field; throws RECURRING_DATE_INVALID when the day does not exist. */
export function requireCalendarDay(value: string): string {
  const day = calendarDay(value);
  if (!day) throw new BusinessError(`Tanggal ${value} bukan tanggal kalender yang valid (YYYY-MM-DD).`, RECURRING_DATE_INVALID);
  return day;
}

/** Throws RECURRING_END_BEFORE_NEXT when an active template would have no due day left. */
export function assertEndCoversNextRun(endDay: string | null, nextRunDay: string): void {
  if (endDay !== null && endDay < nextRunDay) {
    throw new BusinessError(`Tanggal akhir ${endDay} sebelum jatuh tempo berikutnya ${nextRunDay}. Isi tanggal akhir yang lebih lambat atau kosongkan.`, RECURRING_END_BEFORE_NEXT);
  }
}

export function checkNextRunDate(input: NextRunDateInput): NextRunDateResult {
  const day = calendarDay(input.nextRunDate);
  if (!day) {
    return { ok: false, code: RECURRING_DATE_INVALID, message: 'Tanggal berikutnya harus berupa tanggal kalender yang valid (YYYY-MM-DD).' };
  }
  const date = new Date(`${day}T00:00:00.000Z`);
  // The schedule is stored as UTC midnight of its business day. An instant written before that rule
  // (02:00 WIB, 19:00Z the day before) may come back as its UTC day: either form counts as unchanged,
  // and the business day is what is kept.
  const prev = input.previousNextRunDate;
  if (prev && (businessDayOf(prev) === day || prev.toISOString().slice(0, 10) === day)) return { ok: true, date: businessDateValue(prev) };
  if (day < businessToday(input.now)) {
    return { ok: false, code: RECURRING_DATE_PAST, message: 'Tanggal berikutnya tidak boleh sudah lewat.' };
  }
  if (input.lastPostedDay && day <= input.lastPostedDay) {
    return { ok: false, code: RECURRING_DATE_BEFORE_LAST_RUN, message: `Tanggal berikutnya harus setelah jatuh tempo terakhir yang sudah punya jurnal (${input.lastPostedDay}).` };
  }
  return { ok: true, date };
}

export interface JournalTemplateItemInput {
  accountId: string;
  debit: number | string;
  credit: number | string;
  partyId?: string | null;
  description?: string;
}

export interface JournalTemplateDataInput {
  narration: string;
  items: readonly JournalTemplateItemInput[];
}

export interface NormalizedJournalTemplateData {
  narration: string;
  /** Amounts are stored as plain 2-decimal strings, never as floating-point numbers. */
  items: { accountId: string; debit: string; credit: string; description?: string }[];
}

/**
 * Journal template data: no party on any line (owner decision #3), and the lines pass the one line
 * validator (finite plain amounts, at most 2 decimals, one side per line, at least 2 lines, exact balance).
 * Throws BusinessError with the validator's code. Returns the data normalized for storage.
 */
export function validateJournalTemplateData(data: JournalTemplateDataInput): NormalizedJournalTemplateData {
  if (data.items.some((item) => item.partyId != null && item.partyId !== '')) {
    throw new BusinessError('Template jurnal berulang tidak boleh membawa pihak; kosongkan pihak di semua baris.', RECURRING_PARTY_NOT_ALLOWED);
  }
  const result = validateJournalLines(data.items);
  if (!result.ok) {
    const first = result.issues[0];
    throw new BusinessError(journalLineIssueMessage(first), first.code);
  }
  const keep = data.items.map((item) => item.description);
  return {
    narration: data.narration,
    items: result.lines.map((line, i) => ({
      accountId: line.accountId,
      debit: line.debit.toFixed(2),
      credit: line.credit.toFixed(2),
      ...(keep[i] ? { description: keep[i] } : {}),
    })),
  };
}
