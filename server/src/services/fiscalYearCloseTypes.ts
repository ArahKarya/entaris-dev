// Types of the year-close checklist (services/fiscalYearClose.ts), apart so the check modules can
// import them without importing the registry.
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/** At most this many items per check go into a checklist response; `count` is always the full number. */
export const CLOSE_CHECK_ITEM_LIMIT = 50;

export type CloseCheckSeverity = 'block' | 'warn';

/** The fiscal year a check runs for, with its business-day bounds. */
export interface CloseCheckYear {
  id: string;
  name: string;
  startDate: Date;
  endDate: Date;
  /** First and last business day (YYYY-MM-DD). */
  startDay: string;
  endDay: string;
  /** Half-open instant range covering the year: [startDay 00:00, day after endDay 00:00) WIB. */
  gte: Date;
  lt: Date;
}

/**
 * One month of a fiscal year, for the month-end check (services/monthEndCheck.ts). startDay..lt are the
 * month's, so a check that reads its rows by date reads the month; id, name, startDate and endDate stay
 * the year's.
 */
export interface CloseCheckMonth extends CloseCheckYear {
  /** YYYY-MM. */
  month: string;
  yearStartDay: string;
  yearEndDay: string;
  /** Start of the year's first business day. */
  yearGte: Date;
  /** The business day the check runs on. */
  today: string;
}

/** What the baseline holds for an item: up to this amount, of the same sign, it was accepted. */
export interface AcceptedDifference {
  amount: string;
  /** The amount first accepted, when it was lowered since. */
  initialAmount: string | null;
  reason: string | null;
  memoNumber: string | null;
  /** Last day (YYYY-MM-DD) on which the year it was accepted in can still be corrected. */
  settleBefore: string | null;
}

/**
 * The baseline covers a difference of the same sign that is no larger, and none at all (rule 40): what
 * shrinks passes, what is new, larger or of the other sign blocks.
 */
export function coversSmaller(current: Prisma.Decimal, baseline: Prisma.Decimal): boolean {
  if (current.isZero()) return true;
  return current.isNegative() === baseline.isNegative() && current.abs().lessThanOrEqualTo(baseline.abs());
}

/** One thing that stands in the way, e.g. a draft invoice or a journal whose ledger rows differ. */
export interface CloseCheckItem {
  /** Stable key, unique within the check; baseline rows match on it. */
  key: string;
  /** The keys whose baseline amounts together cover the item, when it stands for several; only `key` otherwise. */
  baselineKeys?: readonly string[];
  /** Record type, e.g. 'SalesInvoice', 'JournalEntry', 'FiscalYear'. */
  kind: string;
  /** Document number, asset, account role or year name. */
  label: string;
  /** Business day of the record (YYYY-MM-DD), when it has one. */
  date?: string;
  /** Amount involved, two decimals; baseline-aware checks always set it. */
  amount?: string;
  /** Quantity involved, for an item about stock and not money. */
  quantity?: string;
  /** Set by the runner: the baseline covers the item (see coversSmaller) and it does not block. */
  baselined?: boolean;
  /** Set by the runner on an item with a baseline, covered or not. */
  accepted?: AcceptedDifference;
  /**
   * Month-end check only: a difference at the month end that the balances of today do not have, so the
   * year close does not see it. Old history the tables cannot rebuild (reports/agingAsOf.ts), or a
   * mistake corrected in a later month. A check that finds nothing else warns.
   */
  historyOnly?: boolean;
}

export interface CloseCheckOutcome {
  /** Number of items found; may be larger than `items` when the check caps its list. */
  count: number;
  items: CloseCheckItem[];
}

export interface CloseCheck {
  /** Stable id (kebab-case); clients label the check by it. */
  id: string;
  severity: CloseCheckSeverity;
  /**
   * The check's items may be baselined. Its run() must then return every item (count ===
   * items.length), each with a key and an amount.
   */
  baselineAware?: boolean;
  /** Whether the baseline amount still covers an item's current amount; coversSmaller when left out. */
  baselineCovers?(current: Prisma.Decimal, baseline: Prisma.Decimal): boolean;
  /**
   * The amounts are as of the year end while the keys have no year, so one baseline row serves every
   * year. A capture then leaves closed years out: the first amount stored under a key stays, and it
   * has to come from a year still to be closed.
   */
  yearEndAmounts?: boolean;
  /**
   * run() finds its rows by the year they are booked to, not by date. It must return every item, each with
   * a date: the month-end check keeps those of its month.
   */
  byFiscalYear?: boolean;
  /** What the month-end check runs instead of run(), for a check whose run() compares today's balances. */
  runMonth?(tx: Tx, month: CloseCheckMonth): Promise<CloseCheckOutcome>;
  run(tx: Tx, fy: CloseCheckYear): Promise<CloseCheckOutcome>;
}
