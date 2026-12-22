import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PieChart } from 'lucide-react';
import api from '../../lib/api';
import { formatRupiah } from '@/lib/format';
import { WidgetCard } from '../dashboard-kit/WidgetCard';
import { DonutBreakdown } from '../dashboard-kit/DonutBreakdown';

interface Props {
  startDate?: string;
  endDate?: string;
}

interface ExpenseRow {
  accountId: string;
  accountName: string;
  amount: number;
}

export default function ExpenseBreakdown({ startDate, endDate }: Props) {
  const { t } = useTranslation('dashboard');
  const { data, isLoading, isError, refetch } = useQuery<ExpenseRow[]>({
    queryKey: ['dashboard-expense-breakdown', startDate, endDate],
    queryFn: async () => (await api.get('/dashboard/expense-breakdown', { params: { startDate, endDate } })).data,
  });
  const rows = data ?? [];
  // The donut takes the accounts with a net debit; a net credit (refund, correction) is listed below it.
  const charted = rows.filter((r) => r.amount > 0);
  const credited = rows.filter((r) => r.amount < 0);
  // The summary describes the slices drawn, so it counts the charted accounts only.
  const chartedTotal = charted.reduce((s, d) => s + d.amount, 0);
  const creditTotal = credited.reduce((s, d) => s + d.amount, 0);

  return (
    <WidgetCard
      title={t('expenseBreakdown.title')}
      description={t('widgetsShared.selectedPeriod')}
      icon={PieChart}
      href="/reports/profit-loss"
      hrefLabel={t('expenseBreakdown.profitLoss')}
      isLoading={isLoading}
      isError={isError}
      onRetry={() => void refetch()}
      isEmpty={!!data && rows.length === 0}
      emptyIcon={PieChart}
      emptyText={t('expenseBreakdown.empty')}
      minHeight={290}
    >
      {charted.length > 0 && (
        <DonutBreakdown
          data={charted.map((r) => ({ key: r.accountId, label: r.accountName, value: r.amount }))}
          formatValue={(n) => formatRupiah(n, { compact: true })}
          summary={t('expenseBreakdown.summary', { total: formatRupiah(chartedTotal), count: charted.length })}
          caption={t('expenseBreakdown.caption')}
          valueHeader={t('widgetsShared.amount')}
          legendLimit={5}
        />
      )}
      {credited.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('expenseBreakdown.creditRows', { count: credited.length, total: formatRupiah(creditTotal, { negative: 'parens' }) })}
        </p>
      )}
    </WidgetCard>
  );
}
