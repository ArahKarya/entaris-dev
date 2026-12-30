/** The company's VAT status on a purchase document's date, with the shares the forms need. */
import { useMemo } from 'react';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';
import { purchaseVatOn, type CompanyVatSettings, type PurchaseVat } from './purchase-vat';

export function usePurchaseVat(day: string): PurchaseVat {
  const settings = useCompanySettings() as CompanyVatSettings | null;
  return useMemo(() => purchaseVatOn(settings, day), [settings, day]);
}
