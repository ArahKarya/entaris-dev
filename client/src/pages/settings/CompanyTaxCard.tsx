/** Settings > Profil Perusahaan: tax status of the company and the start dates that belong to it. */
import { useTranslation } from 'react-i18next';
import { DateInput, Field } from '@/components/shared';
import { FormNumberInput } from '@/components/ui/number-input';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { TaxStatusFields } from '@/components/settings/TaxStatusFields';
import type { TaxStatusErrors, TaxStatusForm } from '@/components/settings/tax-status';
import { isSuperAdmin } from '@/lib/permissions';

interface CompanyTaxCardProps {
  form: TaxStatusForm;
  onChange: (next: TaxStatusForm) => void;
  errors: TaxStatusErrors;
  disabled: boolean;
}

/** A Non PKP company that was PKP before: its documents of those days keep that status. */
const PKP_PERIOD = [
  { key: 'pkpSince', label: 'company.since', hint: 'company.wasPkpHint' },
  { key: 'pkpUntil', label: 'company.until', hint: 'company.untilHint' },
] as const;
const START_DATES = ['deliveryAccrualFrom', 'purchaseMonthDepreciationFrom'] as const;

export function CompanyTaxCard({ form, onChange, errors, disabled }: CompanyTaxCardProps) {
  const { t } = useTranslation('vat');
  const superAdmin = isSuperAdmin();
  const error = (key: keyof TaxStatusForm) => (errors[key] ? t(`company.errors.${errors[key]}`) : undefined);
  return (
    <SettingsCard title={t('company.title')} description={t('company.description')}>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <TaxStatusFields form={form} onChange={onChange} errors={errors} disabled={disabled} showsPkpPeriod />
        {form.taxStatus === 'NON_PKP' && PKP_PERIOD.map(({ key, label, hint }) => (
          <Field key={key} label={t(label)} hint={t(hint)} error={error(key)}>
            {(control) => <DateInput {...control} disabled={disabled} value={form[key]} onChange={(value) => onChange({ ...form, [key]: value })} />}
          </Field>
        ))}
        {form.taxStatus === 'PKP' && (
          <Field label={t('company.shared')} hint={t('company.sharedHint')} error={error('sharedVatCreditPct')}>
            <FormNumberInput min={0} max={100} step="0.01" value={form.sharedVatCreditPct} onChange={(e) => onChange({ ...form, sharedVatCreditPct: e.target.value })} />
          </Field>
        )}
        {START_DATES.map((key) => (
          <Field key={key} label={t(`company.${key}`)} hint={t(superAdmin ? `company.${key}Hint` : 'company.superAdminOnly')} error={error(key)}>
            {(control) => <DateInput {...control} disabled={disabled || !superAdmin} value={form[key]} onChange={(value) => onChange({ ...form, [key]: value })} />}
          </Field>
        ))}
      </div>
    </SettingsCard>
  );
}
