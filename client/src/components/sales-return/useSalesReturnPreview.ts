import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import { useDebounce } from '@/hooks/useDebounce';

/** Wait after the last keystroke before asking the server again. */
const PREVIEW_DEBOUNCE_MS = 400;

interface RequestLine {
  quantity: number;
  restock: boolean;
}

/** A return of an Invoice, or of a Surat Jalan whose goods are not billed yet. */
export type SalesReturnRequest =
  | { salesInvoiceId: string; date: string; items: (RequestLine & { salesInvoiceItemId: string })[] }
  | { deliveryOrderId: string; date: string; items: (RequestLine & { deliveryOrderItemId: string })[] };

/** The preview of a return of a Surat Jalan (services/salesReturnDeliveryPlan.ts deliveryReturnPreviewBody). */
export interface DeliveryReturnPreview {
  /** Goods given away: the PPN the note carried comes back. */
  freeGoods: boolean;
  stockValue: string;
  taxAmount: string;
}

/** POST /sales-returns/preview: money as 2-dp strings (services/salesReturnPlan.ts salesReturnPreviewBody). */
export interface SalesReturnPreview {
  lines: {
    salesInvoiceItemId: string;
    itemName: string;
    quantity: number;
    unit: string;
    restock: boolean;
    warehouseId: string | null;
    amount: string;
    adjustmentShare: string;
    netAmount: string;
    taxAmount: string;
    pphAmount: string;
    total: string;
  }[];
  grossAmount: string;
  /** Share of the invoice's biaya lain − potongan; negative for a discount. */
  adjustment: string;
  /** DPP neto, debited to Retur Penjualan. */
  subtotal: string;
  taxAmount: string;
  pphAmount: string;
  totalReturn: string;
  outstanding: string;
  received: string;
  alreadyCredited: string;
  arReduce: string;
  credit: string;
  residual: string;
}

/** The figures the panel shows; the approval of a queued return gets only these. */
export type SalesReturnFigures = Pick<SalesReturnPreview, 'grossAmount' | 'adjustment' | 'subtotal' | 'taxAmount' | 'pphAmount' | 'totalReturn' | 'arReduce' | 'credit'>;

export interface SalesReturnPreviewState<P = SalesReturnPreview> {
  preview: P | undefined;
  /** The server's refusal (the submit would raise it too), or null. */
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
 * Server preview of a sales return (E4-R5): the values the submit would post now, from the same
 * plan, nothing saved. Asked only for a request with at least one line; pass null otherwise.
 */
export function useSalesReturnPreview<P = SalesReturnPreview>(request: SalesReturnRequest | null, enabled = true): SalesReturnPreviewState<P> {
  const key = request && request.items.length > 0 ? JSON.stringify(request) : null;
  const debouncedKey = useDebounce(key, PREVIEW_DEBOUNCE_MS);
  const query = useQuery<P>({
    queryKey: ['sales-return-preview', debouncedKey],
    queryFn: async () => (await api.post('/sales-returns/preview', JSON.parse(debouncedKey!))).data,
    enabled: enabled && !!debouncedKey,
    // Keep the last figures (dimmed) while the next request runs, instead of a blank panel.
    placeholderData: (prev) => prev,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const settled = key !== null && key === debouncedKey;
  return {
    preview: key === null ? undefined : query.data,
    error: settled ? errorMessage(query.error) : null,
    loading: key !== null && (query.isFetching || key !== debouncedKey),
    current: settled && !query.isFetching && !query.isError,
  };
}
