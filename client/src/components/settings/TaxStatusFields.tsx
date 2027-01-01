/** Tax status, PKP start and VAT rate: the part of the tax settings the setup wizard asks too. */
import { useTranslation } from 'react-i18next';
import { DateInput, Field } from '@/components/shared';
import { FormNumberInput } from '@/components/ui/number-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { withStatus, type TaxStatusErrors, type TaxStatusForm } from './tax-status';

interface TaxStatusFieldsProps {
  form: TaxStatusForm;
  onChange: (next: TaxStatusForm) => void;
  errors: TaxStatusErrors;
  required?: boolean;
  disabled?: boolean;
  /** The form also shows "PKP sejak" and "PKP sampai" for a Non PKP company (Settings); the wizard does not. */
  showsPkpPeriod?: boolean;
}

export function TaxStatusFields({ form, onChange, errors, required, disabled, showsPkpPeriod = false }: TaxStatusFieldsProps) {
  const { t } = useTranslation('vat');
  const error = (key: keyof TaxStatusForm) => (errors[key] ? t(`company.errors.${errors[key]}`) : undefined);
  return (
    <>
      <Field label={t('company.status.label')} hint={t('company.status.hint')} required={required} error={error('taxStatus')}>
        {(control) => (
          <Select
            value={form.taxStatus}
            disabled={disabled}
            onValueChange={(v) => (v === 'PKP' || v === 'NON_PKP') && onChange(withStatus(form, v, undefined, { keepsPkpPeriod: showsPkpPeriod }))}
          >
            <SelectTrigger {...control}>
              <SelectValue placeholder={t('company.status.placeholder')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="PKP">{t('company.status.PKP')}</SelectItem>
              <SelectItem value="NON_PKP">{t('company.status.NON_PKP')}</SelectItem>
            </SelectContent>
          </Select>
        )}
      </Field>
      {form.taxStatus === 'PKP' && (
        <>
          <Field label={t('company.since')} required error={error('pkpSince')}>
            {(control) => <DateInput {...control} disabled={disabled} value={form.pkpSince} onChange={(pkpSince) => onChange({ ...form, pkpSince })} />}
          </Field>
          <Field label={t('company.rate')} required error={error('defaultVatPct')}>
            <FormNumberInput min={0} max={100} step="0.01" value={form.defaultVatPct} onChange={(e) => onChange({ ...form, defaultVatPct: e.target.value })} />
          </Field>
        </>
      )}
    </>
  );
}
