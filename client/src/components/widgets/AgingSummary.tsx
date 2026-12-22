import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Clock } from 'lucide-react';
import api from '../../lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ScrollRegion } from '../dashboard-kit/ScrollRegion';
import { WidgetCard } from '../dashboard-kit/WidgetCard';

interface AgingBucket {
  label: string;
  amount: number;
}

interface AgingData {
  /** Business day of the position (YYYY-MM-DD). */
  asOf?: string;
  /**
   * Five age buckets, plus a sixth for manual adjustments and the GL difference when either side has
   * one (server services/reports/agingViews.ts agingWidgetView), so the buckets add up to the totals.
   */
  receivable: AgingBucket[];
  payable: AgingBucket[];
  totalReceivable: number;
  totalPayable: number;
  /** Parties per side whose GL differs from the aging (a manual adjustment alone is not a difference). */
  partiesWithDifferenceReceivable?: number;
  partiesWithDifferencePayable?: number;
}

const BUCKET_BG = ['bg-success', 'bg-info', 'bg-warning', 'bg-danger', 'bg-foreground/70'];
/** Buckets with an age; any after them hold what has no age (adjustments + the GL difference). */
const AGE_BUCKETS = BUCKET_BG.length;

function Bar({ buckets, label }: { buckets: AgingBucket[]; label: string }) {
  // Widths share the positive amounts: the bucket without age can be negative, so the total is no base.
  const total = buckets.reduce((s, b) => s + Math.max(b.amount, 0), 0);
  return (
    <div
      role="img"
      aria-label={`${label}: ${buckets.map((b) => `${b.label} ${formatRupiah(b.amount)}`).join(', ')}`}
      className="flex h-3 overflow-hidden rounded-sm bg-muted"
    >
      {total > 0 &&
        buckets.map((b, i) => {
          const pct = (b.amount / total) * 100;
          return pct > 0 ? <div key={b.label} className={BUCKET_BG[i] ?? 'bg-muted-foreground'} style={{ width: `${pct}%` }} /> : null;
        })}
    </div>
  );
}

export default function AgingSummary() {
  const { t } = useTranslation('dashboard');
  const { data, isLoading, isError, refetch } = useQuery<AgingData>({
    queryKey: ['aging-summary'],
    queryFn: async () => (await api.get('/dashboard/aging-summary')).data,
  });
  const hasDifference = (data?.partiesWithDifferenceReceivable ?? 0) + (data?.partiesWithDifferencePayable ?? 0) > 0;

  return (
    <WidgetCard
      title={t('agingSummary.title')}
      description={data?.asOf ? t('agingSummary.asOf', { date: formatDate(data.asOf) }) : undefined}
      icon={Clock}
      href="/reports/aging-ar"
      hrefLabel={t('widgetsShared.detail')}
      isLoading={isLoading}
      isError={isError}
      onRetry={() => void refetch()}
      minHeight={230}
    >
      {data && (
        <div className="space-y-4">
          {([
            [t('agingSummary.ar'), data.receivable, data.totalReceivable],
            [t('agingSummary.ap'), data.payable, data.totalPayable],
          ] as const).map(([label, buckets, total]) => (
            <div key={label}>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-medium text-muted-foreground">{label}</span>
                <span className="num text-xs font-semibold text-foreground">{formatRupiah(total)}</span>
              </div>
              <Bar buckets={buckets} label={label} />
            </div>
          ))}
          <ScrollRegion label={t('agingSummary.detailLabel')} className="overflow-x-auto border border-border">
            <table className="w-full min-w-[320px] border-collapse text-xs">
              <caption className="sr-only">{t('agingSummary.caption')}</caption>
              <thead className="bg-muted text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-1.5 text-left font-medium">{t('agingSummary.age')}</th>
                  <th scope="col" className="px-3 py-1.5 text-right font-medium">{t('agingSummary.receivable')}</th>
                  <th scope="col" className="px-3 py-1.5 text-right font-medium">{t('agingSummary.payable')}</th>
                </tr>
              </thead>
              <tbody>
                {data.receivable.map((b, i) => {
                  // The row without age is flagged only for a GL difference, as the aging page flags it.
                  const flagged = i >= AGE_BUCKETS && hasDifference;
                  return (
                    <tr key={b.label} className={cn('border-t border-border', flagged && 'bg-warning-subtle text-warning-text')}>
                      <th scope="row" className={cn('px-3 py-1.5 text-left font-normal', !flagged && 'text-foreground')}>
                        <span className="flex items-center gap-1.5">
                          {flagged
                            ? <AlertTriangle role="img" aria-label={t('agingSummary.needsReview')} className="size-3 shrink-0" />
                            : <span aria-hidden className={cn('size-2 rounded-sm', BUCKET_BG[i] ?? 'bg-muted-foreground')} />}
                          {b.label}
                        </span>
                      </th>
                      <td className="num px-3 py-1.5 text-right">{formatRupiah(b.amount, { compact: true })}</td>
                      <td className="num px-3 py-1.5 text-right">{formatRupiah(data.payable[i]?.amount ?? 0, { compact: true })}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollRegion>
        </div>
      )}
    </WidgetCard>
  );
}
