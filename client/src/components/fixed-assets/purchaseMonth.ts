import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import { LOCALE } from '@/lib/format';

/** Land (1.6.1) and buildings (1.6.2) of the standard chart; the server uses the same accounts when nobody ticked. */
export const isLandOrBuildingAccount = (accountNumber?: string): boolean => /^1\.6\.[12](\.|$)/.test(accountNumber ?? '');

/**
 * First depreciated month of an asset bought on `day` ("YYYY-MM-DD"), as "Maret 2027": the month of the
 * purchase from the company's start date on (null = always), the month after it for an older purchase.
 */
export function firstDepreciationMonth(day: string, purchaseMonthFrom: string | null): string {
  const [year, month] = day.split('-').map(Number);
  const offset = purchaseMonthFrom === null || day >= purchaseMonthFrom.slice(0, 10) ? 0 : 1;
  return new Intl.DateTimeFormat(LOCALE, { month: 'long', year: 'numeric' }).format(new Date(year, month - 1 + offset, 1));
}

/** The company's start date of depreciation from the purchase month; undefined while it is not known. */
export function usePurchaseMonthFrom(enabled: boolean): string | null | undefined {
  const { data } = useQuery({
    queryKey: ['settings', 'purchase-month-depreciation'],
    queryFn: async () =>
      (await api.get<{ purchaseMonthDepreciationFrom?: string | null } | null>('/settings/company')).data?.purchaseMonthDepreciationFrom ?? null,
    enabled,
  });
  return data;
}
