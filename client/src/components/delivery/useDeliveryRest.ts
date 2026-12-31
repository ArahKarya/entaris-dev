import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import type { RestCloseKind } from './deliveryRest';
import { approverName } from '@/components/approvals/approverName';

function errorText(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : fallback;
}

type RestRequest =
  | { action: 'close'; kind: RestCloseKind; date: string; reason: string }
  | { action: 'reopen'; closureId: string; date: string; reason: string };

export interface PriceLine {
  deliveryOrderItemId: string;
  price: number | null;
  discountPct: number | null;
  taxPct: number | null;
}

/**
 * Prices of a Surat Jalan, and closing or reopening its rest. They move the accrual journals of ended months, so
 * journals are refreshed too. A role without approval.bypass gets 202: queued, nothing is posted yet.
 */
export function useDeliveryRest(noteId: string) {
  const { t } = useTranslation('delivery');
  const queryClient = useQueryClient();
  const refresh = () => {
    for (const key of ['delivery-orders', 'delivery-order-detail', 'journals', 'period-lock', 'fiscal-years']) queryClient.invalidateQueries({ queryKey: [key] });
  };
  const change = useMutation({
    mutationFn: ({ action, ...body }: RestRequest) => api.post(`/delivery-orders/${noteId}/${action}-remainder`, body),
    onSuccess: (res, { action }) => {
      if (res.data?.pendingApproval) {
        queryClient.invalidateQueries({ queryKey: ['approval-pending', 'DeliveryOrderCloseRemainder', noteId] });
        queryClient.invalidateQueries({ queryKey: ['approval-requests'] });
        toast.success(t('rest.toast.queued', { approver: approverName(res.data) }));
        return;
      }
      refresh();
      toast.success(t(action === 'close' ? 'rest.toast.closed' : 'rest.toast.reopened'));
    },
    onError: (err: unknown) => toast.error(errorText(err, t('rest.toast.failed'))),
  });
  const savePrices = useMutation({
    mutationFn: (items: readonly PriceLine[]) => api.put(`/delivery-orders/${noteId}/prices`, { items }),
    onSuccess: () => {
      refresh();
      toast.success(t('prices.saved'));
    },
  });
  return { change, savePrices, priceError: savePrices.isError ? errorText(savePrices.error, t('prices.failed')) : '' };
}
