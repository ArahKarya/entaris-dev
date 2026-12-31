/** State, server preview and submit of the purchase invoice price revision dialog (E5-R13). */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import {
  buildReviseLines, initialReviseForm, setReviseField, setReviseTreatment,
  type ReviseField, type ReviseForm, type ReviseRequestLine, type ReviseSourceLine,
} from './revise-price';
import type { VatRegime, VatTreatment } from '@/components/purchase/purchase-vat';
import { usePurchaseVat } from '@/components/purchase/usePurchaseVat';
import { useRevisionPreview, type RevisionPreviewState } from './useRevisionPreview';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

const MIN_REASON = 10;

interface RevisePayload {
  lines: ReviseRequestLine[];
  reason: string;
  previewTotalDelta?: number;
  previewToCredit?: number;
}

export interface InvoiceReviseState {
  open: boolean;
  openRevise: () => void;
  close: () => void;
  form: ReviseForm;
  setField: (lineId: string, field: ReviseField, value: string) => void;
  setTreatment: (lineId: string, value: VatTreatment) => void;
  /** The company's VAT status on the Invoice date, and the shared percentage of today. */
  regime: VatRegime;
  sharedPct: number | null;
  invalidLineIds: readonly string[];
  /** Number of lines the revision would change. */
  changedCount: number;
  reason: string;
  setReason: (value: string) => void;
  preview: RevisionPreviewState;
  pending: boolean;
  submit: () => void;
}

export function useInvoiceRevise(invoiceId: string | null, items: readonly ReviseSourceLine[]): InvoiceReviseState {
  const { t } = useTranslation('sales');
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ReviseForm>({});
  const [reason, setReason] = useState('');
  // The detail the drawer already loaded: its own date decides about VAT, not today.
  const detail = queryClient.getQueryData<{ date?: string }>(['purchase-invoice-detail', invoiceId]);
  const { regime, sharedPct } = usePurchaseVat(detail?.date?.slice(0, 10) ?? '');
  const built = useMemo(() => buildReviseLines(items, form, regime), [items, form, regime]);
  const lines = built.ok ? built.lines : null;
  const preview = useRevisionPreview(invoiceId, lines, open);

  const close = () => setOpen(false);
  const reset = () => {
    setOpen(false);
    setForm({});
    setReason('');
  };

  const { key: idempotencyKey } = useIdempotencyKey(open && invoiceId);
  const mutation = useMutation({
    mutationFn: (payload: RevisePayload) => api.post(`/purchase/invoices/${invoiceId}/revise-price`, payload, { idempotencyKey }),
    onSuccess: (res) => {
      if (res.data?.pendingApproval) {
        // Not applied yet, only queued: no detail refresh.
        queryClient.invalidateQueries({ queryKey: ['approval-pending', 'PurchaseInvoiceRevisePrice', invoiceId] });
        queryClient.invalidateQueries({ queryKey: ['approval-requests'] });
        toast.success(t('invoiceDetailDrawer.toast.sentForApproval'));
        reset();
        return;
      }
      for (const key of ['purchase-invoice-detail', 'purchase-invoices', 'inventory-items', 'stock-movements', 'journals']) {
        queryClient.invalidateQueries({ queryKey: key === 'purchase-invoice-detail' ? [key, invoiceId] : [key] });
      }
      toast.success(t('invoiceDetailDrawer.toast.priceRevised'));
      reset();
    },
    onError: (err: unknown) => {
      const data = (err as { response?: { data?: { error?: unknown } } }).response?.data;
      toast.error(typeof data?.error === 'string' ? data.error : t('invoiceDetailDrawer.toast.reviseFailed'));
    },
  });

  const submit = () => {
    if (!built.ok) {
      toast.error(t('invoiceDetailDrawer.toast.invalidRevisionTerms'));
      return;
    }
    if (built.lines.length === 0) {
      toast.error(t('invoiceDetailDrawer.toast.noPriceChanged'));
      return;
    }
    if (reason.trim().length < MIN_REASON) {
      toast.error(t('invoiceDetailDrawer.toast.reasonTooShort'));
      return;
    }
    // The total and Supplier credit shown are the ones posted: the server refuses when its result
    // differs (REVISION_PREVIEW_CHANGED).
    const shown = preview.current && preview.preview
      ? { previewTotalDelta: Number(preview.preview.totalDelta), previewToCredit: Number(preview.preview.toCredit ?? 0) }
      : {};
    mutation.mutate({ lines: built.lines, reason: reason.trim(), ...shown });
  };

  return {
    open,
    openRevise: () => {
      setForm(initialReviseForm(items));
      setReason('');
      setOpen(true);
    },
    close,
    form,
    setField: (lineId, field, value) => setForm((prev) => setReviseField(prev, lineId, field, value)),
    setTreatment: (lineId, value) => setForm((prev) => setReviseTreatment(prev, lineId, value)),
    regime,
    sharedPct,
    invalidLineIds: built.ok ? [] : built.invalidLineIds,
    changedCount: built.ok ? built.lines.length : 0,
    reason,
    setReason,
    preview,
    pending: mutation.isPending,
    submit,
  };
}
