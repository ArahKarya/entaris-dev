/**
 * Whether the server can read a pasted date or amount: mirrors normalizeDateInput and parseMoney in
 * server/src/utils/cashBookRules.ts. The text itself is sent as typed; this only marks the row in the
 * preview before it is sent.
 */

/** YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY or DD.MM.YYYY, and a day that exists. */
export function isReadableDate(text: string): boolean {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(text);
  const local = iso ? null : /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  const parts = iso ? [iso[1], iso[2], iso[3]] : local ? [local[3], local[2], local[1]] : null;
  if (!parts) return false;
  const [y, m, d] = parts.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export type AmountProblem = 'invalid' | 'negative';

/** Why an amount that is not blank would be refused, or null. */
export function amountProblem(text: string): AmountProblem | null {
  const bare = text.trim().replace(/^(rp\.?|idr)\s*/i, '').replace(/\s+/g, '');
  const inBrackets = /^\(.*\)$/.test(bare);
  const inner = inBrackets ? bare.slice(1, -1) : bare;
  const minus = inner.startsWith('-');
  const digits = minus ? inner.slice(1) : inner;
  if (!/^[0-9.,]+$/.test(digits) || !/[0-9]/.test(digits)) return 'invalid';
  const marks = [...digits.matchAll(/[.,]/g)].map((m) => m[0]);
  const last = marks[marks.length - 1];
  // The last mark is the decimal mark when both occur, so it can occur only once then.
  if (new Set(marks).size === 2 && marks.filter((m) => m === last).length > 1) return 'invalid';
  return inBrackets !== minus ? 'negative' : null;
}
