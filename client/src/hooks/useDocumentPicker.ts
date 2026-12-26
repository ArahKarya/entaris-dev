import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useDebounce } from './useDebounce';

export const DOCUMENT_PICKER_LIMIT = 50;
const DEBOUNCE_MS = 300;

export interface DocumentPage<T> {
  data: T[];
  /** Matching documents on the server (may exceed the loaded page). */
  total: number;
}

interface UseDocumentPickerOptions<T> {
  /** Everything the list depends on besides the search text (party, kind). */
  queryKey: readonly unknown[];
  fetchPage: (search: string) => Promise<DocumentPage<T>>;
  selectedId: string;
  enabled: boolean;
}

/**
 * A document found on the server by number or party, so an old one is found as well as a recent one.
 * Rows of an earlier search are never offered while a new one runs, and the chosen document stays
 * known after the search text is cleared.
 */
export function useDocumentPicker<T extends { id: string }>({ queryKey, fetchPage, selectedId, enabled }: UseDocumentPickerOptions<T>) {
  const [typed, setTyped] = useState('');
  const [picked, setPicked] = useState<T | null>(null);
  const wanted = typed.trim();
  const search = useDebounce(wanted, DEBOUNCE_MS);
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: [...queryKey, search],
    queryFn: () => fetchPage(search),
    enabled,
  });
  const settled = wanted === search;
  const rows = settled ? data?.data ?? [] : [];
  return {
    rows,
    total: settled ? data?.total ?? 0 : 0,
    selected: rows.find((r) => r.id === selectedId) ?? (picked?.id === selectedId ? picked : null),
    /** Call with the chosen id before storing it. */
    remember: (id: string) => setPicked(rows.find((r) => r.id === id) ?? null),
    searching: wanted !== '',
    loading: !settled || isFetching,
    failed: settled && isError && !isFetching,
    setSearch: setTyped,
    retry: () => void refetch(),
  };
}

export type DocumentPickerState<T extends { id: string }> = ReturnType<typeof useDocumentPicker<T>>;
