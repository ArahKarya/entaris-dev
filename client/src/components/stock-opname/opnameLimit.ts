/** The normal limit of a count line (GET /stock-opname/shrinkage): what is above it needs a reason. */
import { countDifferences, type SystemStockRow } from './opnameCount';

export interface OpnameLimit {
  itemId: string;
  ratePct: number;
  /** ITEM: its own production; COMPANY: the average of all production, when its own runs are too few. */
  basis: 'ITEM' | 'COMPANY';
  runCount: number;
  /** What earlier counts of the month already took of the limit. */
  takenQty: number;
  limitQty: number;
}

export interface OpnameLimits {
  months: number;
  reasonMin: number;
  /** An item left out has no production history: its limit is 0. */
  byItem: Readonly<Record<string, OpnameLimit>>;
}

/** Quantities have 3 decimals. */
const round = (value: number): number => Math.round(value * 1000) / 1000;

export const aboveLimit = (difference: number, limit: OpnameLimit | undefined): number =>
  Math.max(round(Math.abs(difference) - (limit?.limitQty ?? 0)), 0);

/** Lines above their limit whose reason is too short. None while the limits are not known: the server checks as well. */
export function missingReasons(
  rows: SystemStockRow[], counts: Record<string, string>, limits: OpnameLimits | undefined, reasonOf: (itemId: string) => string,
): SystemStockRow[] {
  if (!limits) return [];
  return countDifferences(rows, counts)
    .filter((d) => aboveLimit(d.difference, limits.byItem[d.itemId]) > 0 && reasonOf(d.itemId).trim().length < limits.reasonMin);
}
