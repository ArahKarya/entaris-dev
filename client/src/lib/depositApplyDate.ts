/**
 * Date rules of a deposit apply on the client (server: assertApplyDate in services/depositSettlement.ts).
 * The application date may not fall before the deposit or the Invoice, nor after today.
 */
import { toLocalIsoDate } from './date';

const MS_PER_DAY = 86_400_000;

/** Server error codes of a dated apply or its cancel, mapped to the i18n hint key the forms show. */
const APPLY_ERROR_HINTS: Record<string, ApplyErrorHint> = {
  DEPOSIT_APPLY_BEFORE_DEPOSIT: 'beforeDeposit',
  DEPOSIT_APPLY_BEFORE_INVOICE: 'beforeInvoice',
  DEPOSIT_APPLY_FUTURE_DATE: 'future',
  PERIOD_CLOSED: 'periodClosed',
  PERIOD_LOCKED: 'periodLocked',
};

export type ApplyDateIssue = 'required' | 'beforeFloor' | 'future';
export type ApplyErrorHint = 'beforeDeposit' | 'beforeInvoice' | 'future' | 'periodClosed' | 'periodLocked';

/**
 * Calendar day of a stored document date. A date-only value at UTC midnight keeps its day (as the
 * server's businessDay reads it); any other instant is read in the browser's calendar.
 */
export function storedDay(value: string | null | undefined): string | null {
  if (!value) return null;
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return null;
  if (instant.getTime() % MS_PER_DAY === 0) return instant.toISOString().slice(0, 10);
  return toLocalIsoDate(instant);
}

/** Earliest allowed application day: the later of the deposit day and the Invoice day. */
export function applyDateFloor(depositDate: string | null | undefined, invoiceDate: string | null | undefined): string | null {
  const days = [storedDay(depositDate), storedDay(invoiceDate)].filter((d): d is string => d !== null);
  if (days.length === 0) return null;
  return days.reduce((a, b) => (a > b ? a : b));
}

/** What is wrong with the chosen day, or null when the server would accept its date part. */
export function applyDateIssue(day: string, floor: string | null, today: string): ApplyDateIssue | null {
  if (!day) return 'required';
  if (floor && day < floor) return 'beforeFloor';
  if (day > today) return 'future';
  return null;
}

/** i18n hint key (under `<block>.errorHints`) for a coded server error, or null for other errors. */
export function applyErrorHintKey(code: unknown): ApplyErrorHint | null {
  return typeof code === 'string' && Object.hasOwn(APPLY_ERROR_HINTS, code) ? APPLY_ERROR_HINTS[code] : null;
}
