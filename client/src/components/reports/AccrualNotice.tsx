import { useTranslation } from 'react-i18next';
import { formatDate, formatRupiah } from '@/lib/format';
import { ReportNotice } from '@/components/report-kit';

interface Props {
  /** First day the month-end accrual covers (meta.accrualFrom); null while it is off. */
  from: string | null | undefined;
  /** Accrued revenue in the total of the period. */
  amount: number;
}

/** Tells the reader from which day revenue follows the delivery at a month end, and how much of the total that is. */
export function AccrualNotice({ from, amount }: Props) {
  const { t } = useTranslation('reports');
  if (!from) return null;
  return (
    <ReportNotice tone="info">
      <p className="text-xs">{t('accrualNotice.rule', { date: formatDate(from) })}</p>
      {amount !== 0 && <p className="mt-1 text-xs">{t('accrualNotice.amount', { amount: formatRupiah(amount, { negative: 'parens' }) })}</p>}
    </ReportNotice>
  );
}
