import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import { useDebounce } from '@/hooks/useDebounce';
import type { ReviseRequestLine, RevisionPreview } from './revise-price';

/** Wait after the last keystroke before asking the server again. */
const PREVIEW_DEBOUNCE_MS = 400;

export interface RevisionPreviewState {
  preview: RevisionPreview | undefined;
  /** The server's refusal (the revision would raise it too), or null. */
  error: string | null;
  loading: boolean;
  /** True while the shown preview belongs to the lines being typed (not an older debounce step). */
  current: boolean;
}

function errorMessage(err: unknown): string | null {
  if (!err) return null;
  const data = (err as { response?: { data?: { error?: unknown } } }).response?.data;
  return typeof data?.error === 'string' ? data.error : (err as Error).message ?? null;
}

/**
 * Server preview of a price revision (POST /purchase/invoices/:id/revise-price/preview): the real
 * revision run and rolled back, nothing written. Asked only for a non-empty set of lines.
 */
export function useRevisionPreview(
  invoiceId: string | null | undefined,
  lines: readonly ReviseRequestLine[] | null,
  enabled = true,
): RevisionPreviewState {
  const key = lines && lines.length > 0 ? JSON.stringify(lines) : null;
  const debouncedKey = useDebounce(key, PREVIEW_DEBOUNCE_MS);
  const query = useQuery<RevisionPreview>({
    queryKey: ['purchase-invoice-revise-preview', invoiceId, debouncedKey],
    queryFn: async () => (await api.post(`/purchase/invoices/${invoiceId}/revise-price/preview`, { lines: JSON.parse(debouncedKey!) })).data,
    enabled: enabled && !!invoiceId && !!debouncedKey,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  return {
    preview: query.data,
    error: errorMessage(query.error),
    loading: query.isFetching || (key !== null && key !== debouncedKey),
    current: key !== null && key === debouncedKey && !query.isFetching,
  };
}
