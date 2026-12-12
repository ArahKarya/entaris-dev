// The refund limit of a source Receive / Pay, read from GET /payments/:id `refundable` (PR-8.P5b).
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import type { Refundable } from '@/components/payments/RefundLimit';

/** The refund limit of a direct source payment; undefined while loading or without a source. */
export function useRefundable(sourcePaymentId: string, enabled: boolean): Refundable | null | undefined {
  const { data } = useQuery({
    queryKey: ['payment-refundable', sourcePaymentId],
    queryFn: async () => ((await api.get(`/payments/${sourcePaymentId}`)).data?.refundable ?? null) as Refundable | null,
    enabled: enabled && !!sourcePaymentId,
  });
  return enabled && sourcePaymentId ? data : undefined;
}
