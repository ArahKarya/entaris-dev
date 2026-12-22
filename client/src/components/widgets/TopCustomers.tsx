import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Trophy, Users } from 'lucide-react';
import api from '../../lib/api';
import { formatRupiah } from '@/lib/format';
import { WidgetCard } from '../dashboard-kit/WidgetCard';

interface TopParty {
  partyId: string;
  partyName: string;
  /** Documents less returns in the period. */
  total: number;
  rank: number;
}

interface Props {
  startDate?: string;
  endDate?: string;
}

export default function TopCustomers({ startDate, endDate }: Props = {}) {
  const { t } = useTranslation('dashboard');
  const { data, isLoading, isError, refetch } = useQuery<TopParty[]>({
    queryKey: ['dashboard-top-customers', startDate, endDate],
    queryFn: async () => (await api.get('/dashboard/top-customers', { params: { startDate, endDate } })).data,
  });

  return (
    <WidgetCard
      title={t('topCustomers.title')}
      description={t('topCustomers.description')}
      icon={Users}
      href="/parties"
      hrefLabel={t('topCustomers.customers')}
      isLoading={isLoading}
      isError={isError}
      onRetry={() => void refetch()}
      isEmpty={!!data && data.length === 0}
      emptyIcon={Trophy}
      emptyText={t('topCustomers.empty')}
    >
      <ol className="space-y-2.5">
        {(data ?? []).map((c) => (
          <li key={c.partyId} className="flex items-center gap-3">
            <span className="num w-6 text-center text-sm font-semibold text-muted-foreground">{c.rank}</span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{c.partyName}</span>
            <span className="num text-xs font-semibold text-foreground">{formatRupiah(c.total, { negative: 'parens' })}</span>
          </li>
        ))}
      </ol>
    </WidgetCard>
  );
}
