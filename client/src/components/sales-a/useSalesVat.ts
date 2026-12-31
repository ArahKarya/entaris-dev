/** The company's VAT status on a sales document's date, for a Customer. */
import { useMemo } from 'react';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';
import type { CompanyVatSettings } from '@/components/purchase/purchase-vat';
import { salesVatOn, type SalesVat } from './sales-vat';

export const useVatSettings = () => useCompanySettings() as CompanyVatSettings | null;

export function useSalesVat(day: string, isWapu: boolean): SalesVat {
  const settings = useVatSettings();
  return useMemo(() => salesVatOn(settings, day, isWapu), [settings, day, isWapu]);
}
