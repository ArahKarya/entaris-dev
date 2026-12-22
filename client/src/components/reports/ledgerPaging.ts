import { useInfiniteQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import type { AccountLedger, LedgerEntry } from './LedgerAccountCard';

// Paged ledger lines (E2-R17, G-68): GET /reports/ledger-detail answers one account's lines from a
// cursor, with the running balance continuing from the previous page, and says truncated +
// nextCursor while more lines follow. The ledger book page, its account cards and the account
// drawer all read further lines through here.

export interface LedgerRange {
  startDate?: string;
  endDate?: string;
}

/** The most lines GET /reports/ledger-detail answers per request (LEDGER_PAGE_MAX on the server). */
export const LEDGER_DETAIL_MAX_LIMIT = 5000;

export async function fetchLedgerDetail(
  accountId: string,
  range: LedgerRange,
  page: { cursor?: string | null; limit?: number } = {},
): Promise<AccountLedger> {
  const params: Record<string, string> = { accountId };
  if (range.startDate) params.startDate = range.startDate;
  if (range.endDate) params.endDate = range.endDate;
  if (page.cursor) params.cursor = page.cursor;
  if (page.limit) params.limit = String(page.limit);
  const r = await api.get('/reports/ledger-detail', { params });
  return r.data as AccountLedger;
}

const nextCursorOf = (page: AccountLedger): string | undefined =>
  page.truncated && page.nextCursor ? page.nextCursor : undefined;

/**
 * Pages of one account's lines starting at `firstCursor` (null = from the first line of the range).
 * With `auto` false nothing is fetched until loadMore() is called; loaded pages stay in the query
 * cache, so a card that unmounts and comes back keeps them. `snapshot` names the response the cursor
 * came from (the ledger book's dataUpdatedAt): a refetched book starts a fresh set of pages instead
 * of reusing pages read before lines were added or backdated after the cursor.
 */
export function useLedgerLinePages(
  accountId: string | null,
  range: LedgerRange,
  opts: { firstCursor: string | null; auto: boolean; snapshot?: number },
) {
  const query = useInfiniteQuery({
    queryKey: ['ledger-detail', accountId, range.startDate ?? '', range.endDate ?? '', opts.firstCursor, opts.snapshot ?? 0],
    queryFn: ({ pageParam }) => fetchLedgerDetail(accountId as string, range, { cursor: pageParam }),
    initialPageParam: opts.firstCursor,
    getNextPageParam: nextCursorOf,
    enabled: opts.auto && !!accountId,
    staleTime: opts.auto ? 0 : Infinity,
  });
  const pages = query.data?.pages ?? [];
  const entries: LedgerEntry[] = pages.flatMap((p) => p.entries);
  const loadMore = () => {
    if (query.isFetching) return;
    if (pages.length === 0) void query.refetch();
    else void query.fetchNextPage();
  };
  return {
    first: pages[0],
    entries,
    /** No page fetched yet, or the last one fetched says more lines follow. */
    hasMore: pages.length === 0 ? !!opts.firstCursor : query.hasNextPage,
    loadMore,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    refetch: query.refetch,
  };
}

/**
 * Every line of an account after its first page, walking nextCursor in the largest pages the server
 * allows. Stops as soon as the collected lines pass `maxLines` and answers null then, so a caller
 * with a row limit does not keep reading a ledger it cannot export.
 */
export async function fetchRemainingLines(
  account: AccountLedger,
  range: LedgerRange,
  maxLines: number,
): Promise<LedgerEntry[] | null> {
  const lines: LedgerEntry[] = [];
  let cursor = account.truncated ? (account.nextCursor ?? null) : null;
  while (cursor) {
    const page = await fetchLedgerDetail(account.accountId, range, { cursor, limit: LEDGER_DETAIL_MAX_LIMIT });
    lines.push(...page.entries);
    if (lines.length > maxLines) return null;
    cursor = nextCursorOf(page) ?? null;
  }
  return lines;
}
