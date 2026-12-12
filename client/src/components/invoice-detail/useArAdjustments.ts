import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';

/** Whether the remainder can be closed: something open, at most the limit, invoice not cancelled. */
export function canCloseRemainder(outstanding: number, limit: number, invoiceCancelled: boolean): boolean {
  return !invoiceCancelled && outstanding > 0 && outstanding <= limit;
}

/** The server's message for a refused request, else `fallback`. */
function errorText(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : fallback;
}

/**
 * Close remainder of a sales invoice and its cancel (E4-R15). Both move the outstanding, the
 * status and the Customer balance, and post or void a journal, so all of those are refreshed. A
 * close by a role without approval.bypass comes back 202 (queued, SalesInvoiceCloseRemainder).
 */
export function useArAdjustments(invoiceId: string | null) {
  const { t } = useTranslation('sales');
  const queryClient = useQueryClient();
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['sales-invoice-detail', invoiceId] });
    queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
    queryClient.invalidateQueries({ queryKey: ['parties'] });
    queryClient.invalidateQueries({ queryKey: ['journals'] });
  };
  const close = useMutation({
    mutationFn: (amount: number) => api.post(`/sales/invoices/${invoiceId}/close-remainder`, { amount }),
    onSuccess: (res) => {
      if (res.data?.pendingApproval) {
        // A role without approval.bypass only queued it: nothing posted yet.
        queryClient.invalidateQueries({ queryKey: ['approval-pending', 'SalesInvoiceCloseRemainder', invoiceId] });
        queryClient.invalidateQueries({ queryKey: ['approval-requests'] });
        toast.success(t('invoiceArAdjustments.toast.queued'));
        return;
      }
      refresh();
      toast.success(t('invoiceArAdjustments.toast.closed'));
    },
    onError: (err: unknown) => toast.error(errorText(err, t('invoiceArAdjustments.toast.closeFailed'))),
  });
  const cancel = useMutation({
    mutationFn: (adjustmentId: string) => api.post(`/sales/invoices/${invoiceId}/close-remainder/${adjustmentId}/cancel`, {}),
    onSuccess: () => {
      refresh();
      toast.success(t('invoiceArAdjustments.toast.cancelled'));
    },
    onError: (err: unknown) => toast.error(errorText(err, t('invoiceArAdjustments.toast.cancelFailed'))),
  });
  return { close, cancel };
}
