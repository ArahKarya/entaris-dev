// GET /reconciliation/:id read in pages (E2-R21): every response carries the reconciliation with its
// live figures and one page of the outstanding book entries, with unmatchedTruncated +
// unmatchedNextCursor while more follow. The first page gives the figures; later pages only add
// entries. Invalidating ['reconciliation', id] refetches every loaded page from fresh cursors.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import type { Money, StatementLine } from './reconciliationMath';

export interface ReconciliationItem extends StatementLine {
  reconciliationId: string;
  ledgerEntryId: string | null;
  statementDesc: string | null;
  statementDate: string | null;
}

export interface LedgerEntry {
  id: string;
  date: string;
  debit: Money;
  credit: Money;
  description: string | null;
  referenceType: string;
  referenceId: string;
  referenceNumber?: string | null;
}

export interface Tally {
  count: number;
  total: Money;
}

export interface ReconciliationDetail {
  id: string;
  accountId: string;
  /** balance = the account's ledger balance today (not the statement-date figure). */
  account: { id: string; name: string; accountNumber: string; balance: Money };
  statementDate: string;
  /** The statement date as a WIB business day, YYYY-MM-DD. */
  statementDay?: string;
  statementBalance: Money;
  /** Draft: the ledger as of the statement day, recomputed on every read; Completed: frozen at completion. */
  bookBalance: Money;
  status: string;
  notes: string | null;
  items?: ReconciliationItem[];
  /** Draft only (null once Completed): the reconciling items and the difference they leave. */
  outstandingBook?: Tally | null;
  unmatchedStatement?: Tally | null;
  carriedStatement?: Tally | null;
  difference?: Money | null;
  unmatchedLedgerEntries?: LedgerEntry[];
  unmatchedTruncated?: boolean;
  unmatchedNextCursor?: string | null;
}

export const reconciliationQueryKey = (id: string) => ['reconciliation', id] as const;

async function fetchPage(id: string, cursor: string | null): Promise<ReconciliationDetail> {
  const params = cursor ? { cursor } : undefined;
  return (await api.get<ReconciliationDetail>(`/reconciliation/${id}`, { params })).data;
}

const nextCursorOf = (page: ReconciliationDetail): string | undefined =>
  page.unmatchedTruncated && page.unmatchedNextCursor ? page.unmatchedNextCursor : undefined;

export function useReconciliationDetail(id: string) {
  const query = useInfiniteQuery({
    queryKey: reconciliationQueryKey(id),
    queryFn: ({ pageParam }) => fetchPage(id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: nextCursorOf,
  });
  const pages = query.data?.pages ?? [];
  return {
    detail: pages[0],
    entries: pages.flatMap((p) => p.unmatchedLedgerEntries ?? []),
    hasMore: query.hasNextPage,
    loadMore: () => {
      if (!query.isFetching) void query.fetchNextPage();
    },
    isLoadingMore: query.isFetchingNextPage,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
  };
}

export interface MatchCandidate {
  ledgerEntryId: string;
  date: string;
  description: string | null;
  referenceNumber: string | null;
  /** tinggi: the only possible pair in both directions. */
  keyakinan: 'tinggi' | 'rendah';
}

export interface LineSuggestion {
  itemId: string;
  candidateCount: number;
  /** At most three, the best one first. */
  candidates: MatchCandidate[];
}

interface SuggestionPage {
  items: LineSuggestion[];
  nextCursor: string | null;
}

async function fetchSuggestions(id: string): Promise<LineSuggestion[]> {
  const items: LineSuggestion[] = [];
  let cursor: string | null = null;
  do {
    const params: Record<string, string | number> = cursor ? { limit: 500, cursor } : { limit: 500 };
    const { data } = await api.get<SuggestionPage>(`/reconciliation/${id}/suggestions`, { params });
    items.push(...data.items);
    cursor = data.nextCursor;
  } while (cursor);
  return items;
}

/** Suggested book entries per unmatched statement line; its key sits under the detail's, so both reload together. */
export function useMatchSuggestions(id: string, enabled: boolean): { byItem: ReadonlyMap<string, LineSuggestion>; failed: boolean } {
  const { data, isError } = useQuery({ queryKey: [...reconciliationQueryKey(id), 'suggestions'], queryFn: () => fetchSuggestions(id), enabled });
  return { byItem: new Map((enabled ? data : undefined)?.map((s) => [s.itemId, s])), failed: enabled && isError };
}
