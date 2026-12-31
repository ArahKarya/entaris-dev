/** "PPN masukan" of one purchase line: credited, part of the cost, or shared. Never prefilled by the form. */
import { useTranslation } from 'react-i18next';
import { OptionPicker } from '@/components/purchase-cash/OptionPicker';
import { formatNumber } from '@/lib/format';
import type { VatTreatment } from './purchase-vat';

interface VatTreatmentPickerProps {
  id?: string;
  value: VatTreatment | null | undefined;
  onChange: (value: VatTreatment) => void;
  sharedPct: number | null;
  /** A deduction line (negative VAT) cannot be credited. */
  deduction?: boolean;
  /** Name of the line for a screen reader, e.g. its number. */
  line: string | number;
  invalid?: boolean;
  /** Choices the document no longer allows. */
  unavailable?: readonly VatTreatment[];
}

export function VatTreatmentPicker({ id, value, onChange, sharedPct, deduction = false, line, invalid, unavailable = [] }: VatTreatmentPickerProps) {
  const { t } = useTranslation('vat');
  return (
    <OptionPicker
      id={id}
      aria-label={t('purchase.treatmentRow', { line })}
      aria-required
      aria-invalid={invalid || undefined}
      searchable={false}
      placeholder={t('purchase.pick')}
      value={value ?? ''}
      onChange={(v) => v && onChange(v as VatTreatment)}
      options={[
        { value: 'CREDITABLE', label: t('purchase.CREDITABLE'), disabled: deduction || unavailable.includes('CREDITABLE') },
        { value: 'NON_CREDITABLE', label: t('purchase.NON_CREDITABLE') },
        {
          value: 'SHARED',
          label: sharedPct === null ? t('purchase.sharedNotSet') : t('purchase.SHARED', { pct: formatNumber(sharedPct, { maxDecimals: 2 }) }),
          disabled: deduction || sharedPct === null || unavailable.includes('SHARED'),
        },
      ]}
    />
  );
}
