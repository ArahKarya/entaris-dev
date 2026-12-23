import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDate } from '@/lib/format';
import { formatMoney, type DuplicateBill } from './payment-request';

/** Open purchase invoices that may be the same bill, listed where Finance confirms them with a reason. */
export function DuplicateBillNotice({ bills }: { bills: readonly DuplicateBill[] }) {
  const { t } = useTranslation('finance');
  if (bills.length === 0) return null;
  return (
    <div role="status" className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden />
      <div className="min-w-0 space-y-1">
        <p className="font-medium">{t('duplicateBills.title')}</p>
        <ul className="space-y-1">
          {bills.map((b) => (
            <li key={b.id}>
              {t('duplicateBills.item', { number: b.invoiceNumber, date: formatDate(b.date), total: formatMoney(b.grandTotal), outstanding: formatMoney(b.outstanding) })}
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground">{t('duplicateBills.hint')}</p>
      </div>
    </div>
  );
}
