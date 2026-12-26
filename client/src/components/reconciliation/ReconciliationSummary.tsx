/**
 * Figures of one reconciliation as of its statement date (E2-R21): the book balance on that day, the
 * statement balance, the running difference after the reconciling items, and how the difference is
 * built. A Completed reconciliation shows the figures frozen at completion.
 */
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Building2, CheckCircle2, CreditCard } from 'lucide-react';
import { formatDate, formatNumber, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { StatCard } from '@/components/shared';
import { isZeroAmount, liveMatchCount } from './reconciliationMath';
import type { ReconciliationDetail, Tally } from './useReconciliationDetail';

/** The difference is shown to the cent: a 0.40 gap must not read as Rp 0. */
const exact = (v: ReconciliationDetail['difference']) => formatRupiah(v, { decimals: 2 });
/** Short form for the card, with the exact amount under it; below a thousand the cents stay. */
const short = (v: ReconciliationDetail['difference']) => formatRupiah(v, { compact: true, decimals: 2 });

interface Props {
  detail: ReconciliationDetail;
}

export function ReconciliationSummary({ detail }: Props) {
  const { t } = useTranslation('finance');
  const items = detail.items ?? [];
  const day = formatDate(detail.statementDay ?? detail.statementDate);
  const live = detail.status === 'Draft' && detail.difference != null;
  const balanced = live && isZeroAmount(detail.difference);

  return (
    <>
      <section aria-label={t('reconciliationWorkspace.summary.label')} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label={t('reconciliationWorkspace.summary.bookAsOf', { date: day })}
          icon={CreditCard}
          value={formatRupiah(detail.bookBalance, { compact: true })}
          valueTitle={formatRupiah(detail.bookBalance)}
          hint={live ? formatRupiah(detail.bookBalance) : t('reconciliationWorkspace.summary.frozen')}
        />
        <StatCard label={t('reconciliationWorkspace.summary.statement')} icon={Building2} value={formatRupiah(detail.statementBalance, { compact: true })} valueTitle={formatRupiah(detail.statementBalance)} hint={formatRupiah(detail.statementBalance)} />
        <StatCard
          label={t('reconciliationWorkspace.summary.difference')}
          icon={AlertTriangle}
          value={live ? <span className={balanced ? 'text-success-text' : 'text-warning-text'}>{short(detail.difference)}</span> : '—'}
          valueTitle={live ? exact(detail.difference) : undefined}
          hint={!live ? t('reconciliationWorkspace.summary.completedHint') : balanced ? t('reconciliationWorkspace.summary.balanced') : t('reconciliationWorkspace.summary.unbalanced')}
        />
        <StatCard
          label={t('reconciliationWorkspace.summary.matched')}
          icon={CheckCircle2}
          value={`${formatNumber(liveMatchCount(items))} / ${formatNumber(items.length)}`}
          hint={t('reconciliationWorkspace.summary.matchedHint')}
        />
      </section>
      {live && <DifferenceBreakdown detail={detail} day={day} />}
    </>
  );
}

interface BreakdownRowProps {
  label: string;
  value: string;
  strong?: boolean;
}

function BreakdownRow({ label, value, strong }: BreakdownRowProps) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className={strong ? 'font-semibold text-foreground' : 'text-muted-foreground'}>{label}</dt>
      <dd className={cn('num whitespace-nowrap text-foreground', strong && 'font-semibold')}>{value}</dd>
    </div>
  );
}

/** Statement balance - (book + unmatched statement lines - outstanding book entries) = difference. */
function DifferenceBreakdown({ detail, day }: { detail: ReconciliationDetail; day: string }) {
  const { t } = useTranslation('finance');
  const tally = (v: Tally | null | undefined) => ({ count: v?.count ?? 0, total: v?.total ?? 0 });
  const own = tally(detail.unmatchedStatement);
  const carried = tally(detail.carriedStatement);
  const outstanding = tally(detail.outstandingBook);
  const k = 'reconciliationWorkspace.breakdown';

  return (
    <section aria-label={t(`${k}.label`)} className="rounded-lg border border-border bg-card px-4 py-3 text-sm shadow-[var(--shadow-1)]">
      <h2 className="mb-1 text-sm font-semibold text-foreground">{t(`${k}.title`)}</h2>
      <dl className="divide-y divide-border">
        <BreakdownRow label={t(`${k}.book`, { date: day })} value={exact(detail.bookBalance)} />
        <BreakdownRow label={t(`${k}.unmatchedStatement`, { count: own.count })} value={exact(own.total)} />
        {carried.count > 0 && <BreakdownRow label={t(`${k}.carriedStatement`, { count: carried.count })} value={exact(carried.total)} />}
        <BreakdownRow label={t(`${k}.outstandingBook`, { count: outstanding.count })} value={exact(outstanding.total)} />
        <BreakdownRow label={t(`${k}.statement`)} value={exact(detail.statementBalance)} />
        <BreakdownRow label={t(`${k}.difference`)} value={exact(detail.difference)} strong />
      </dl>
    </section>
  );
}
