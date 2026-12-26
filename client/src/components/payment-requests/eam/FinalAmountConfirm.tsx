/** Shown when a bill is posted with another amount than its own: paying settles the whole bill, so the person says that it is the final one. */
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { exactRupiah } from '@/lib/format';
import { Checkbox } from '@/components/ui/checkbox';

interface FinalAmountConfirmProps {
  amount: number;
  billed: number;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export function FinalAmountConfirm({ amount, billed, checked, onChange }: FinalAmountConfirmProps) {
  const { t } = useTranslation('eam');
  const id = useId();
  return (
    <div role="group" aria-labelledby={`${id}-text`} className="space-y-2 rounded-md bg-warning-subtle px-3 py-2.5 text-sm text-warning-text">
      <p id={`${id}-text`} role="status">
        {t('eamBills.pay.amountDiffers', {
          amount: exactRupiah(amount), billed: exactRupiah(billed), difference: exactRupiah(Math.abs(amount - billed)),
        })}
      </p>
      <p className="text-xs">{t('eamBills.pay.amountDiffersInstalments')}</p>
      <div className="flex items-center gap-2">
        <Checkbox id={id} checked={checked} onCheckedChange={(next) => onChange(next === true)} />
        <label htmlFor={id} className="font-medium">{t('eamBills.pay.confirmFinalAmount', { amount: exactRupiah(amount) })}</label>
      </div>
    </div>
  );
}
