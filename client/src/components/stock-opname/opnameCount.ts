/**
 * Pure helpers of the stock count form (E3-R11): which lines are sent, and which lines the server's
 * stock as of the count date moved away from since the form showed it.
 */
import { formatNumber } from '@/lib/format';

export const qty = (v: number): string => formatNumber(v, { maxDecimals: 3 });

/** One line of GET /stock-opname/system-stock. */
export interface SystemStockRow {
  itemId: string;
  code: string;
  name: string;
  unit: string;
  systemStock: number;
}

/** A line whose system stock moved since the form showed it: the user checks the count again. */
export interface StaleLine {
  expectedSystemStock: number;
  systemStock: number;
}

/** |shown − as of| above this is a changed stock; same tolerance as the server (quantities have 3 decimals). */
export const STOCK_CHANGE_TOLERANCE = 0.0005;

/** The entered count, or null when the cell is blank or not a number (an untouched line). */
export function parseCount(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Names of the items whose count cannot be read, or null when there are none. Saving would drop those counts. */
export function unreadableItems(rows: SystemStockRow[], unreadable: Readonly<Record<string, unknown>>): string | null {
  return rows.filter((r) => r.itemId in unreadable).map((r) => r.name).join(', ') || null;
}

/** Only the lines the user filled in, each with the system stock the form showed (expectedSystemStock) and the reason given. */
export function buildSubmitLines(rows: SystemStockRow[], counts: Record<string, string>, reasons: Record<string, string> = {}) {
  return rows.flatMap((row) => {
    const actualStock = parseCount(counts[row.itemId]);
    const reason = reasons[row.itemId]?.trim();
    return actualStock === null ? [] : [{ itemId: row.itemId, actualStock, expectedSystemStock: row.systemStock, ...(reason && { reason }) }];
  });
}

/** Filled-in lines whose freshly loaded system stock differs from the one the form showed. */
export function findStaleLines(
  shown: SystemStockRow[],
  fresh: SystemStockRow[],
  counts: Record<string, string>,
): Record<string, StaleLine> {
  const freshById = new Map(fresh.map((r) => [r.itemId, r.systemStock]));
  const out: Record<string, StaleLine> = {};
  for (const row of shown) {
    if (parseCount(counts[row.itemId]) === null) continue;
    const now = freshById.get(row.itemId) ?? 0;
    if (Math.abs(now - row.systemStock) > STOCK_CHANGE_TOLERANCE) {
      out[row.itemId] = { expectedSystemStock: row.systemStock, systemStock: now };
    }
  }
  return out;
}

/** Counted lines, and how many are above or below the system stock. */
export function summarizeCounts(rows: SystemStockRow[], counts: Record<string, string>) {
  const diffs = rows.flatMap((row) => {
    const actual = parseCount(counts[row.itemId]);
    return actual === null ? [] : [actual - row.systemStock];
  });
  return { counted: diffs.length, surplus: diffs.filter((d) => d > 0).length, deficit: diffs.filter((d) => d < 0).length };
}

/** From this share of the system stock a difference is pointed out: more likely a typing error than a loss. */
export const LARGE_DIFFERENCE_SHARE = 0.5;

/** Every counted line that differs from the system stock, the largest share of its stock first. */
export function countDifferences(rows: SystemStockRow[], counts: Record<string, string>) {
  return rows
    .flatMap((row) => {
      const actualStock = parseCount(counts[row.itemId]);
      const difference = actualStock === null ? 0 : actualStock - row.systemStock;
      if (actualStock === null || difference === 0) return [];
      const share = row.systemStock === 0 ? Infinity : Math.abs(difference / row.systemStock);
      return [{ ...row, actualStock, difference, share, large: share >= LARGE_DIFFERENCE_SHARE }];
    })
    .sort((a, b) => (a.share === b.share ? Math.abs(b.difference) - Math.abs(a.difference) : b.share - a.share));
}

/**
 * Lines of a new draft. A line whose stock moved while the form was open keeps the stock it was counted
 * against, so the draft still marks it.
 */
export function buildDraftLines(rows: SystemStockRow[], counts: Record<string, string>, stale: Record<string, StaleLine>, reasons: Record<string, string> = {}) {
  return buildSubmitLines(rows, counts, reasons).map((l) => ({ ...l, expectedSystemStock: stale[l.itemId]?.expectedSystemStock ?? l.expectedSystemStock }));
}
