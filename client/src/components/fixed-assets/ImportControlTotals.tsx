/** The balance sheet totals an opening balance file has to equal, typed by the user per account. */
import { useTranslation } from 'react-i18next';
import { Field } from '@/components/shared';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import type { ControlAccount, ControlTotals } from './import-check';

interface ImportControlTotalsProps {
  accounts: readonly ControlAccount[];
  totals: ControlTotals;
  onChange: (totals: ControlTotals) => void;
}

export function ImportControlTotals({ accounts, totals, onChange }: ImportControlTotalsProps) {
  const { t } = useTranslation('assetTax');
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div>
        <p className="text-sm font-medium text-foreground">{t('import.control.title')}</p>
        <p className="text-xs text-muted-foreground">{t('import.control.hint')}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {accounts.map(({ id, label }) => (
          <Field key={id} label={label} required>
            {(control) => <MoneyInput {...control} value={totals[id] ?? null} onChange={(amount) => onChange({ ...totals, [id]: amount })} />}
          </Field>
        ))}
      </div>
    </div>
  );
}
