/** What setting the month lock accrues by itself (server: services/periodLockAccrual.ts). */
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';

/** Checks of the month that this preview tells better: a missing pair is posted by the lock itself. */
export const TOLD_BY_PREVIEW: ReadonlySet<string> = new Set(['delivery-accrual', 'delivery-price-missing']);

export interface AccrualRefusal {
  code: string;
  deliveryOrderId: string | null;
  doNumber: string | null;
  message: string;
}
export interface AccrualPreview {
  enabled: boolean;
  months: { month: string; notes: number; net: string; vat: string; refusals: AccrualRefusal[] }[];
}

export const useAccrualPreview = (target: string | null) => useQuery({
  queryKey: ['period-lock', 'accruals', target],
  queryFn: async () => (await api.get<AccrualPreview>('/period-lock/accruals', { params: { lockDate: target } })).data,
  enabled: target !== null,
  staleTime: 0,
  retry: false,
});

/** Every note once, also when it holds up more than one month. */
export const refusalsOf = (preview: AccrualPreview | undefined): AccrualRefusal[] => {
  const all = (preview?.months ?? []).flatMap((m) => m.refusals);
  return all.filter((r, i) => all.findIndex((other) => other.message === r.message) === i);
};
