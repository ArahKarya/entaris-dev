// Client rules of a bank reconciliation as of the statement date (E2-R21, owner decision #8): a match
// needs the statement line amount to equal the book entry's debit - credit exactly, and Complete is
// offered only at a 0.00 difference. Amounts arrive as Decimal strings and are compared in whole
// cents, never through floating-point sums.
import i18n from '@/i18n';

export type Money = number | string;

export interface StatementLine {
  id: string;
  isMatched: boolean;
  statementAmount: Money | null;
  /** Matched to a book entry voided since: counted as unmatched until it is unmatched and matched again. */
  matchedEntryCancelled?: boolean;
}

const AMOUNT = /^(-)?(\d+)(?:\.(\d+))?$/;

/** The amount in whole cents (rounded half away from zero past two decimals); null if not a number. */
export function amountCents(value: Money | null | undefined): bigint | null {
  if (value === null || value === undefined || value === '') return null;
  const text = typeof value === 'number' ? (Number.isFinite(value) ? value.toFixed(2) : '') : value.trim();
  const m = AMOUNT.exec(text);
  if (!m) return null;
  const fraction = (m[3] ?? '').padEnd(3, '0');
  let cents = BigInt(m[2]) * 100n + BigInt(fraction.slice(0, 2));
  if (Number(fraction[2]) >= 5) cents += 1n;
  return m[1] ? -cents : cents;
}

/** True when the amount is exactly 0.00 (null or unparsable is not zero). */
export function isZeroAmount(value: Money | null | undefined): boolean {
  return amountCents(value) === 0n;
}

/** A book entry's statement-signed amount, debit - credit, in cents. */
export function entryNetCents(entry: { debit: Money; credit: Money }): bigint | null {
  const debit = amountCents(entry.debit);
  const credit = amountCents(entry.credit);
  return debit === null || credit === null ? null : debit - credit;
}

export type LinePick = { line: StatementLine } | { reason: 'noUnmatched' | 'noSameAmount' };

/**
 * The statement line a book entry is matched to: the first line with no match and exactly the same
 * amount. noUnmatched when every line is matched, noSameAmount when none has the entry's amount.
 */
export function pickStatementLine(lines: readonly StatementLine[], entry: { debit: Money; credit: Money }): LinePick {
  const open = lines.filter((l) => !l.isMatched);
  if (open.length === 0) return { reason: 'noUnmatched' };
  const net = entryNetCents(entry);
  const line = net === null ? undefined : open.find((l) => amountCents(l.statementAmount) === net);
  return line ? { line } : { reason: 'noSameAmount' };
}

/** Lines with a live match (a match to a voided entry does not count). */
export const liveMatchCount = (lines: readonly StatementLine[]) =>
  lines.filter((l) => l.isMatched && !l.matchedEntryCancelled).length;

// Coded refusals of services/bankReconciliation.ts and the cash rule (E2-R19). The server message is
// already in the user's language and carries the amounts and dates, so it is shown as is; the code
// names the refusal for a fallback text, and says the figures on screen are stale.
const RECON_ERROR_KEYS = {
  RECON_AMOUNT_MISMATCH: 'finance:reconciliationErrors.amountMismatch',
  RECON_ENTRY_AFTER_STATEMENT: 'finance:reconciliationErrors.entryAfterStatement',
  RECON_ENTRY_ALREADY_MATCHED: 'finance:reconciliationErrors.entryAlreadyMatched',
  RECON_NOT_BALANCED: 'finance:reconciliationErrors.notBalanced',
  RECON_ITEM_MATCHED: 'finance:reconciliationErrors.itemMatched',
  RECON_ITEM_NOT_FOUND: 'finance:reconciliationErrors.itemNotFound',
  RECON_STATEMENT_DATE_INVALID: 'finance:reconciliationErrors.statementDateInvalid',
  CASH_ACCOUNT_NOT_MAPPED: 'finance:reconciliationErrors.cashAccountNotMapped',
} as const;

type ReconErrorCode = keyof typeof RECON_ERROR_KEYS;
const STALE_CODES: ReadonlySet<ReconErrorCode> = new Set([
  'RECON_ENTRY_ALREADY_MATCHED', 'RECON_NOT_BALANCED', 'RECON_ITEM_MATCHED', 'RECON_ITEM_NOT_FOUND',
]);
type ApiError = { response?: { data?: { error?: unknown; code?: unknown } } };

/** The refusal code of a reconciliation request, if the server sent a known one. */
export function reconciliationErrorCode(err: unknown): ReconErrorCode | null {
  const code = (err as ApiError)?.response?.data?.code;
  return typeof code === 'string' && Object.hasOwn(RECON_ERROR_KEYS, code) ? (code as ReconErrorCode) : null;
}

/** Refusals that mean another user or a posting changed the figures: the workspace reloads them. */
export const isStaleFigureRefusal = (err: unknown) => {
  const code = reconciliationErrorCode(err);
  return code !== null && STALE_CODES.has(code);
};

/** The server's message, else the translated text of its code, else `fallback`. */
export function reconciliationErrorMessage(err: unknown, fallback: string): string {
  const message = (err as ApiError)?.response?.data?.error;
  if (typeof message === 'string' && message) return message;
  const code = reconciliationErrorCode(err);
  return code ? i18n.t(RECON_ERROR_KEYS[code]) : fallback;
}
