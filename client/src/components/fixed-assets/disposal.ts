/**
 * Disposal and depreciation arrears (E8-R3, E8-R1): response shapes of the server and the months the
 * arrears dialog offers. The server decides what may be posted; nothing here replaces its checks.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { FiscalYearLite } from '@/components/onboarding/onboarding-state';
import type { DepreciationEntryRow, Money } from './types';

/** Same values as the server's DISPOSAL_KINDS. */
export const DISPOSAL_KINDS = ['SALE', 'SCRAP', 'LOST'] as const;
export type DisposalKind = (typeof DISPOSAL_KINDS)[number];

export const isDisposalKind = (v: unknown): v is DisposalKind => DISPOSAL_KINDS.some((k) => k === v);

/** 409: months up to the disposal date were never charged; needs acknowledgeUnposted. */
export const DISPOSAL_HAS_ARREARS = 'DISPOSAL_HAS_ARREARS';
/** 409: a month may be part of the opening balance already; needs confirmNotInOpening. */
export const DEPRECIATION_MAY_BE_IN_OPENING = 'DEPRECIATION_MAY_BE_IN_OPENING';

/** One month of the schedule, as the disposal preview and the arrears dialog list it. */
export interface DepreciationMonth {
  entryId: string;
  periodDate: string;
  amount: Money;
}

export interface DisposalPreviewLine {
  /** null while the form has no proceeds account yet. */
  accountId: string | null;
  accountNumber: string | null;
  accountName: string | null;
  debit: number;
  credit: number;
}

/** GET /fixed-assets/:id/dispose/preview. */
export interface DisposalPreview {
  acquisitionCost: number;
  /** Including the depreciation posted with the disposal (`items`). */
  accumulatedDepreciation: number;
  bookValue: number;
  /** Positive = gain, negative = loss. */
  gainLoss: number;
  neverChargedAmount: number;
  lines: DisposalPreviewLine[];
  items: (DepreciationMonth & { journalDate: string })[];
  /** Months never charged. */
  skippedItems: (DepreciationMonth & { code: string; message: string })[];
  needsAcknowledge: boolean;
  warnings: string[];
}

const DAY_MS = 86_400_000;
const WIB_OFFSET_MS = 7 * 3_600_000;

/** WIB business day of a server date; exact UTC midnight is a date-only value (same rule as the server). */
export function businessDay(iso: string): string {
  const time = Date.parse(iso);
  return new Date(time % DAY_MS === 0 ? time : time + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

/** "YYYY-MM" of a schedule row. */
export const periodMonth = (periodDate: string): string => businessDay(periodDate).slice(0, 7);

/**
 * Unposted months up to `today` that the ordinary posting leaves out: their fiscal year is closed or was
 * never created, or they lie before the stored cut-over date. A month after the newest fiscal year is not
 * offered: that year only has to be created.
 */
export function arrearsMonths(
  entries: readonly DepreciationEntryRow[],
  years: readonly FiscalYearLite[],
  cutoverDay: string | null,
  today: string,
): DepreciationMonth[] {
  const ranges = years
    .map((y) => ({ start: businessDay(y.startDate), end: businessDay(y.endDate), isClosed: y.isClosed }))
    .sort((a, b) => b.start.localeCompare(a.start));
  const newest = ranges[0];
  if (!newest) return [];
  const missed = entries.filter((e) => {
    const day = businessDay(e.periodDate);
    if (e.isPosted || !(Number(e.amount) > 0) || day > today || day > newest.end) return false;
    const year = ranges.find((r) => r.start <= day && day <= r.end);
    return !year || year.isClosed || (cutoverDay !== null && day < cutoverDay);
  });
  return missed.map(({ id, periodDate, amount }) => ({ entryId: id, periodDate, amount }));
}

/** Refreshes what a disposal, its cancellation or arrears change: the register and the ledger. */
export function invalidateAssetPostings(qc: QueryClient): void {
  for (const key of ['fixed-assets', 'fixed-asset', 'dashboard-fixed-assets', 'journals', 'coa', 'financial-ratios']) {
    void qc.invalidateQueries({ queryKey: [key] });
  }
}
