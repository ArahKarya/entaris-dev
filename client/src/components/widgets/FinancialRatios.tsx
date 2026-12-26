import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Scale, TriangleAlert } from 'lucide-react';
import api from '../../lib/api';
import { formatNumber, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { WidgetCard } from '../dashboard-kit/WidgetCard';

interface RatioData {
  currentRatio: number;
  debtToEquity: number;
  debtToAsset: number;
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  /** Accounts with a balance but no current / non-current group. */
  unclassifiedAccounts?: number;
}

export default function FinancialRatios() {
  const { t } = useTranslation('dashboard');
  const { data, isLoading, isError, refetch } = useQuery<RatioData>({
    queryKey: ['financial-ratios'],
    queryFn: async () => (await api.get('/dashboard/financial-ratios')).data,
  });

  const ratios = data
    ? [
        { label: t('financialRatios.currentRatio'), value: data.currentRatio, good: data.currentRatio >= 1.5 },
        { label: t('financialRatios.debtToEquity'), value: data.debtToEquity, good: data.debtToEquity <= 2 },
        { label: t('financialRatios.debtToAsset'), value: data.debtToAsset, good: data.debtToAsset <= 0.5 },
      ]
    : [];

  return (
    <WidgetCard
      title={t('financialRatios.title')}
      icon={Scale}
      href="/reports/balance-sheet"
      hrefLabel={t('financialRatios.balanceSheet')}
      isLoading={isLoading}
      isError={isError}
      onRetry={() => void refetch()}
      minHeight={230}
    >
      {data && (
        <>
          <ul className="space-y-2">
            {ratios.map((r) => {
              const Icon = r.good ? CheckCircle2 : TriangleAlert;
              return (
                <li key={r.label} className="flex items-center justify-between rounded-md bg-muted/50 p-3">
                  <span className="text-xs font-medium text-muted-foreground">{r.label}</span>
                  <span className={cn('flex items-center gap-1.5 num text-sm font-semibold', r.good ? 'text-success-text' : 'text-warning-text')}>
                    <Icon className="size-4" aria-hidden />
                    {formatNumber(r.value, { decimals: 2 })}x
                    <span className="sr-only">{r.good ? t('financialRatios.healthy') : t('financialRatios.attention')}</span>
                  </span>
                </li>
              );
            })}
          </ul>
          <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-border pt-3 text-center">
            {[
              [t('financialRatios.totalAssets'), data.totalAssets],
              [t('financialRatios.liabilities'), data.totalLiabilities],
              [t('financialRatios.equity'), data.totalEquity],
            ].map(([k, v]) => (
              <div key={k as string} className="min-w-0">
                <dt className="text-[11px] uppercase tracking-wide text-muted-foreground">{k}</dt>
                <dd className="num mt-0.5 truncate text-xs font-semibold text-foreground" title={formatRupiah(v as number, { negative: 'parens' })}>
                  {formatRupiah(v as number, { compact: true, negative: 'parens' })}
                </dd>
              </div>
            ))}
          </dl>
          {(data.unclassifiedAccounts ?? 0) > 0 && (
            <p className="mt-2 text-xs text-warning-text">{t('financialRatios.unclassified', { count: data.unclassifiedAccounts })}</p>
          )}
        </>
      )}
    </WidgetCard>
  );
}
