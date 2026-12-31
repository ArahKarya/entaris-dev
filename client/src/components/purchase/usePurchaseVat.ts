/** The company's VAT status on a purchase document's date, with the shares the forms need. */
import { useCallback, useMemo } from 'react';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';
import { chosenTreatment, purchaseVatOn, type CompanyVatSettings, type PurchaseVat, type VatTreatment } from './purchase-vat';

export function usePurchaseVat(day: string): PurchaseVat {
  const settings = useCompanySettings() as CompanyVatSettings | null;
  return useMemo(() => purchaseVatOn(settings, day), [settings, day]);
}

/** chosenTreatment with the settings of this company. */
export function useChosenTreatment(): (day: string, stored: VatTreatment | null | undefined) => VatTreatment | null {
  const settings = useCompanySettings() as CompanyVatSettings | null;
  return useCallback((day, stored) => chosenTreatment(settings, day, stored), [settings]);
}
