/** The company's tax status as typed in the setup wizard and in Settings, free of React. */
import type { CompanyVatSettings } from '@/components/purchase/purchase-vat';
import { todayLocal } from '@/lib/date';

export interface CompanyTaxFields extends CompanyVatSettings {
  deliveryAccrualFrom?: string | null;
  purchaseMonthDepreciationFrom?: string | null;
}

export interface TaxStatusForm {
  taxStatus: '' | 'PKP' | 'NON_PKP';
  pkpSince: string;
  pkpUntil: string;
  defaultVatPct: string;
  sharedVatCreditPct: string;
  deliveryAccrualFrom: string;
  purchaseMonthDepreciationFrom: string;
}

export type TaxStatusError = 'statusRequired' | 'sinceRequired' | 'rateInvalid' | 'sharedInvalid' | 'untilBeforeSince' | 'untilRequired' | 'accrualFirstDay';
export type TaxStatusErrors = Partial<Record<keyof TaxStatusForm, TaxStatusError>>;

/** Proposed VAT rate of a company that becomes PKP. */
const PROPOSED_VAT_PCT = '11';

const dayOf = (value: string | null | undefined) => value?.slice(0, 10) ?? '';
const pctOf = (value: string | number | null | undefined) => (value == null ? '' : String(Number(value)));

export const taxFormOf = (stored: CompanyTaxFields | null | undefined): TaxStatusForm => ({
  taxStatus: stored?.taxStatus ?? '',
  pkpSince: dayOf(stored?.pkpSince),
  pkpUntil: dayOf(stored?.pkpUntil),
  defaultVatPct: pctOf(stored?.defaultVatPct),
  sharedVatCreditPct: pctOf(stored?.sharedVatCreditPct),
  deliveryAccrualFrom: dayOf(stored?.deliveryAccrualFrom),
  purchaseMonthDepreciationFrom: dayOf(stored?.purchaseMonthDepreciationFrom),
});

/** The day before `day` (YYYY-MM-DD). */
const dayBefore = (day: string): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/**
 * The form after another status is chosen; a company that becomes PKP gets a proposed rate. A Non PKP company
 * reads a PKP start only with its end (purchase-vat.ts regimeOn), so a start alone ends yesterday, or goes when
 * it has not begun yet (screen check L4).
 */
export function withStatus(form: TaxStatusForm, taxStatus: 'PKP' | 'NON_PKP', today: string = todayLocal(), { keepsPkpPeriod = true } = {}): TaxStatusForm {
  if (taxStatus === 'NON_PKP') {
    // Without the PKP period fields (the setup wizard) nobody could see or clear the dates.
    if (!keepsPkpPeriod) return { ...form, taxStatus, pkpSince: '', pkpUntil: '' };
    if (!form.pkpSince || form.pkpUntil) return { ...form, taxStatus };
    const until = dayBefore(today);
    return until >= form.pkpSince ? { ...form, taxStatus, pkpUntil: until } : { ...form, taxStatus, pkpSince: '' };
  }
  return { ...form, taxStatus, pkpUntil: '', defaultVatPct: form.defaultVatPct || PROPOSED_VAT_PCT };
}

const badPct = (value: string) => value.trim() !== '' && !(Number(value) >= 0 && Number(value) <= 100);

export function taxStatusErrors(form: TaxStatusForm, required: boolean): TaxStatusErrors {
  const isPkp = form.taxStatus === 'PKP';
  return {
    ...(required && !form.taxStatus && { taxStatus: 'statusRequired' as const }),
    ...(isPkp && !form.pkpSince && { pkpSince: 'sinceRequired' as const }),
    ...(isPkp && (form.defaultVatPct.trim() === '' || badPct(form.defaultVatPct)) && { defaultVatPct: 'rateInvalid' as const }),
    ...(badPct(form.sharedVatCreditPct) && { sharedVatCreditPct: 'sharedInvalid' as const }),
    ...(form.pkpUntil && (!form.pkpSince || form.pkpUntil < form.pkpSince) && { pkpUntil: 'untilBeforeSince' as const }),
    ...(form.taxStatus === 'NON_PKP' && form.pkpSince && !form.pkpUntil && { pkpUntil: 'untilRequired' as const }),
    ...(form.deliveryAccrualFrom && !form.deliveryAccrualFrom.endsWith('-01') && { deliveryAccrualFrom: 'accrualFirstDay' as const }),
  };
}

/** Tax fields of PUT /settings/company: only what differs from the stored values, because a field left out keeps its value. */
export function taxPayload(form: TaxStatusForm, stored: CompanyTaxFields | null | undefined): Record<string, string | number | null> {
  const before = taxFormOf(stored);
  const changed = (Object.keys(before) as (keyof TaxStatusForm)[]).filter((key) => form[key] !== before[key]);
  return Object.fromEntries(changed.map((key) => {
    const value = form[key];
    if (value === '') return [key, null];
    return [key, key === 'defaultVatPct' || key === 'sharedVatCreditPct' ? Number(value) : value];
  }));
}

export type StatusEffect = 'pkp' | 'nonPkpAfter' | 'nonPkpAll';

/** What saving changes, and from which day; null while the status and its days stay the same. */
export function statusEffect(form: TaxStatusForm, stored: CompanyTaxFields | null | undefined): { effect: StatusEffect; day: string } | null {
  const before = taxFormOf(stored);
  const same = (['taxStatus', 'pkpSince', 'pkpUntil'] as const).every((key) => form[key] === before[key]);
  if (same || !form.taxStatus) return null;
  if (form.taxStatus === 'PKP') return { effect: 'pkp', day: form.pkpSince };
  return form.pkpUntil ? { effect: 'nonPkpAfter', day: form.pkpUntil } : { effect: 'nonPkpAll', day: '' };
}
