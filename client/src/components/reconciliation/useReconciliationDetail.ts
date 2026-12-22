// GET /reconciliation/:id read in pages (E2-R21): every response carries the reconciliation with its
// live figures and one page of the outstanding book entries, with unmatchedTruncated +
// unmatchedNextCursor while more follow. The first page gives the figures; later pages only add
// entries. Invalidating ['reconciliation', id] refetches every loaded page from fresh cursors.
import { useInfiniteQuery } from '@tanstack/react-query';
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
    refetch: query.refetch,
  };
}
