/**
 * The daily report is a page of figures, not a ledger: each balance table prints its largest rows, and
 * one row sums up the others so the columns still add up to the totals above it (finding 72).
 */
export const DAILY_TOP_ROWS = 20;

export interface TopBalances<T> {
  shown: T[];
  /** The rows left out; empty when all are shown. */
  rest: T[];
}

export function topBalances<T>(rows: readonly T[], amountOf: (row: T) => number, max = DAILY_TOP_ROWS): TopBalances<T> {
  const sorted = [...rows].sort((a, b) => amountOf(b) - amountOf(a));
  // A single row left out takes the same line as saying so.
  return sorted.length <= max + 1 ? { shown: sorted, rest: [] } : { shown: sorted.slice(0, max), rest: sorted.slice(max) };
}
