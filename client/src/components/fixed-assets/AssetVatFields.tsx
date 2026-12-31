/** PPN of an asset bought with a new acquisition journal: percentage, rupiah and treatment, with what they make of the cost. */
import { useTranslation } from 'react-i18next';
import { NumberInput } from '@/components/ui/number-input';
import { controlBase } from '@/components/ui/styles';
import { Field } from '@/components/shared';
import { formatNumber, formatRupiah } from '@/lib/format';
import { OptionPicker } from '../purchase-cash/OptionPicker';
import { asksTreatment, type PurchaseVat, type VatTreatment } from '../purchase/purchase-vat';
import { assetVatRupiah, assetVatSplit, lacksVatStatus, type AssetVatValue } from './asset-vat';

interface AssetVatFieldsProps {
  price: number;
  value: AssetVatValue;
  onChange: (value: AssetVatValue) => void;
  vat: PurchaseVat;
  /** Message under the treatment when it was not chosen. */
  error?: string;
}

const numberClass = `${controlBase} h-10 px-3 md:h-9`;

export function AssetVatFields({ price, value, onChange, vat, error }: AssetVatFieldsProps) {
  const { t } = useTranslation('assetTax');
  const { t: tVat } = useTranslation('vat');
  const ppn = assetVatRupiah(price, value);
  const split = assetVatSplit(price, value, vat);
  return (
    <>
      <Field label={t('vat.pct')} hint={vat.defaultPct === null ? undefined : t('vat.pctHint', { pct: vat.defaultPct })}>
        <NumberInput
          step="0.01"
          className={numberClass}
          min={0}
          max={100}
          inputMode="decimal"
          value={value.vatPct}
          onChange={(e) => onChange({ ...value, vatPct: e.target.value, vatAmount: null })}
        />
      </Field>
      <Field label={t('vat.amount')} hint={t('vat.amountHint')}>
        <NumberInput
          step="0.01"
          className={numberClass}
          min={0}
          inputMode="decimal"
          value={value.vatAmount ?? (ppn > 0 ? String(ppn) : '')}
          onChange={(e) => onChange({ ...value, vatPct: '', vatAmount: e.target.value })}
        />
      </Field>
      {asksTreatment(vat.regime, ppn) && (
        <Field label={t('vat.treatment')} required error={error} hint={t('vat.treatmentHint')}>
          {(control) => (
            <OptionPicker
              id={control.id}
              aria-required
              aria-invalid={!!error || undefined}
              aria-describedby={control['aria-describedby']}
              searchable={false}
              placeholder={tVat('purchase.pick')}
              value={value.vatTreatment ?? ''}
              onChange={(v) => v && onChange({ ...value, vatTreatment: v as VatTreatment })}
              options={[
                { value: 'CREDITABLE', label: tVat('purchase.CREDITABLE') },
                { value: 'NON_CREDITABLE', label: tVat('purchase.NON_CREDITABLE') },
                {
                  value: 'SHARED',
                  label: vat.sharedPct === null ? tVat('purchase.sharedNotSet') : tVat('purchase.SHARED', { pct: formatNumber(vat.sharedPct, { maxDecimals: 2 }) }),
                  disabled: vat.sharedPct === null,
                },
              ]}
            />
          )}
        </Field>
      )}
      {lacksVatStatus(ppn, vat) && <p role="alert" className="text-sm text-danger-text sm:col-span-2">{t('vat.errors.statusUnset')}</p>}
      {ppn > 0 && split && (
        <p className="text-sm text-foreground sm:col-span-2" aria-live="polite">
          {t('vat.result', { cost: formatRupiah(split.cost), credited: formatRupiah(split.credited) })}
          {vat.regime !== 'PKP' && <span className="block text-xs text-muted-foreground">{t('vat.inCost')}</span>}
        </p>
      )}
    </>
  );
}
