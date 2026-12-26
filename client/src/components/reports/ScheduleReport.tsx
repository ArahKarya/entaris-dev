import { AlertTriangle, CheckCircle2, Clock, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { TableScroll } from '@/components/ui/scroll-box';
import { focusRing } from '@/components/ui/styles';
import { EmptyState } from '@/components/shared';
import { ReportPage, ReportState, ReportSummaryCards, type SummaryItem } from '@/components/report-kit';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';

export type ScheduleStatus = 'overdue' | 'due_soon' | 'on_track';

export interface ScheduleInvoice {
  id: string;
  invoiceNumber: string;
  partyName: string;
  date: string;
  dueDate: string | null;
  outstanding: number;
  daysUntilDue: number | null;
  status: ScheduleStatus;
}

interface StatusMeta {
  labelKey: `scheduleReport.status.${ScheduleStatus}`;
  variant: NonNullable<BadgeProps['variant']>;
  icon: LucideIcon;
}

const STATUS: Record<ScheduleStatus, StatusMeta> = {
  overdue: { labelKey: 'scheduleReport.status.overdue', variant: 'danger', icon: AlertTriangle },
  due_soon: { labelKey: 'scheduleReport.status.due_soon', variant: 'warning', icon: Clock },
  on_track: { labelKey: 'scheduleReport.status.on_track', variant: 'success', icon: CheckCircle2 },
};

export interface ScheduleReportProps {
  /** Must equal the route registry label. */
  title: string;
  description: string;
  /** "Supplier" / "Customer". */
  partyHeader: string;
  caption: string;
  emptyText: string;
  summary: ReadonlyArray<SummaryItem>;
  invoices: ReadonlyArray<ScheduleInvoice>;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
}

function daysText(days: number | null): string {
  if (days === null) return '—';
  return days < 0
    ? i18n.t('scheduleReport.daysOverdue', { ns: 'reports', count: Math.abs(days) })
    : i18n.t('scheduleReport.daysLeft', { ns: 'reports', count: days });
}

/** Shared layout of the payable / receivable due-date schedules. */
export function ScheduleReport({
  title,
  description,
  partyHeader,
  caption,
  emptyText,
  summary,
  invoices,
  isLoading,
  isError,
  onRetry,
}: ScheduleReportProps) {
  const { t } = useTranslation('reports');
  const th = 'sticky top-0 z-10 whitespace-nowrap border-b border-border bg-muted px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground';
  return (
    <ReportPage
      title={title}
      description={description}
      period={t('scheduleReport.currentPosition')}
      summary={<ReportSummaryCards loading={isLoading} failed={isError} items={summary} />}
    >
      <ReportState isLoading={isLoading} isError={isError} onRetry={onRetry}>
        {invoices.length === 0 ? (
          <div className="rounded-lg border border-border bg-card">
            <EmptyState kind="empty" title={emptyText} compact />
          </div>
        ) : (
        <TableScroll
          label={caption}
          frameClassName="rounded-lg border border-border bg-card shadow-[var(--shadow-1)]"
          className={cn('max-h-[70vh]', focusRing)}
        >
          <table className="w-full border-collapse text-sm">
            <caption className="sr-only">{caption}</caption>
            <thead>
              <tr>
                <th scope="col" className={cn(th, 'text-left')}>{t('scheduleReport.columns.invoiceNumber')}</th>
                <th scope="col" className={cn(th, 'text-left max-sm:hidden')}>{partyHeader}</th>
                <th scope="col" className={cn(th, 'text-left max-sm:hidden')}>{t('reportsShared.date')}</th>
                <th scope="col" className={cn(th, 'text-left max-sm:hidden')}>{t('scheduleReport.columns.dueDate')}</th>
                <th scope="col" className={cn(th, 'text-right')}>{t('scheduleReport.columns.outstanding')}</th>
                <th scope="col" className={cn(th, 'text-right max-sm:hidden')}>{t('scheduleReport.columns.timeLeft')}</th>
                <th scope="col" className={cn(th, 'text-left max-sm:hidden')}>{t('reportsShared.status')}</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((inv) => {
                const meta = STATUS[inv.status];
                const Icon = meta.icon;
                const late = inv.daysUntilDue !== null && inv.daysUntilDue < 0 && 'text-danger-text';
                const status = (
                  <Badge variant={meta.variant}>
                    <Icon className="size-3.5" aria-hidden />
                    {t(meta.labelKey)}
                  </Badge>
                );
                return (
                  <tr key={inv.id} className="border-b border-border hover:bg-muted/50">
                    <th scope="row" className="px-4 py-2.5 text-left text-xs font-medium max-sm:align-top">
                      <span className="whitespace-nowrap font-mono">{inv.invoiceNumber}</span>
                      {/* Phones: the other columns stacked here, so the amount stays in view. */}
                      <span className="mt-0.5 block space-y-1 sm:hidden" data-testid={`phone-line-${inv.id}`}>
                        <span className="block break-words text-sm">{inv.partyName}</span>
                        <span className="block font-normal text-muted-foreground">{t('scheduleReport.columns.dueDate')}: {formatDate(inv.dueDate)}</span>
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          {status}
                          {inv.daysUntilDue !== null && <span className={cn('num', late)}>{daysText(inv.daysUntilDue)}</span>}
                        </span>
                      </span>
                    </th>
                    <td className="px-4 py-2.5 max-sm:hidden">{inv.partyName}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs max-sm:hidden">{formatDate(inv.date)}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs max-sm:hidden">{formatDate(inv.dueDate)}</td>
                    <td className="num whitespace-nowrap px-4 py-2.5 text-right font-medium max-sm:align-top">{formatRupiah(inv.outstanding, { symbol: false })}</td>
                    <td className={cn('num whitespace-nowrap px-4 py-2.5 text-right text-xs font-medium max-sm:hidden', late)}>{daysText(inv.daysUntilDue)}</td>
                    <td className="px-4 py-2.5 max-sm:hidden">{status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
        )}
      </ReportState>
    </ReportPage>
  );
}
