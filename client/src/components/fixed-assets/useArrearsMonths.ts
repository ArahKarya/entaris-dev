import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import { todayLocal } from '@/lib/date';
import type { FiscalYearLite } from '@/components/onboarding/onboarding-state';
import { arrearsMonths, type DepreciationMonth } from './disposal';
import type { DepreciationEntryRow } from './types';

const NO_MONTHS: DepreciationMonth[] = [];

/** The months of a schedule that were never charged and can only be caught up (see arrearsMonths). */
export function useArrearsMonths(entries: readonly DepreciationEntryRow[] | undefined, enabled: boolean) {
  const yearsQuery = useQuery({
    queryKey: ['fiscal-years'],
    queryFn: async () => (await api.get<FiscalYearLite[]>('/fiscal-years')).data,
    enabled,
  });
  const cutoverQuery = useQuery({
    queryKey: ['settings', 'stored-cutover'],
    queryFn: async () => {
      const cutover = (await api.get<{ openingCutover?: { day: string; stored: boolean } | null } | null>('/settings/company')).data?.openingCutover;
      // A date that is only suggested has no opening balance behind it.
      return cutover?.stored ? cutover.day : null;
    },
    enabled,
  });
  const years = yearsQuery.data;
  const cutoverDay = cutoverQuery.data;
  const months = useMemo(
    () => (enabled && entries && years && cutoverDay !== undefined ? arrearsMonths(entries, years, cutoverDay, todayLocal()) : NO_MONTHS),
    [enabled, entries, years, cutoverDay],
  );
  return { months, failed: enabled && (yearsQuery.isError || cutoverQuery.isError) };
}
