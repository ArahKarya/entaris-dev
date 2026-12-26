import { useMemo } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { AlertTriangle, CheckCircle2, Clock, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import api from '@/lib/api';
import { downloadExcel } from '@/lib/exportExcel';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { DataTable, FilterBar, listTableProps } from '@/components/shared';
import { ExportMenu, ReportPage, ReportSummaryCards, type SummaryItem } from '@/components/report-kit';
import { useListState } from '@/hooks/useListState';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';

export type ScheduleStatus = 'overdue' | 'due_soon' | 'on_track';

interface ScheduleInvoice {
  id: string;
  invoiceNumber: string;
  customerName?: string;
  supplierName?: string;
  date: string;
  dueDate: string | null;
  outstanding: number;
  daysUntilDue: number;
  status: ScheduleStatus;
}

/** Over every invoice that matches the filters, not only the page shown. */
export interface ScheduleSummary {
  totalOutstanding: number;
  overdueAmount: number;
  dueSoonAmount: number;
  totalInvoices: number;
}

interface ScheduleResponse {
  invoices: ScheduleInvoice[];
  summary: ScheduleSummary;
  total: number;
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
const STATUSES = Object.keys(STATUS) as ScheduleStatus[];
const FILTER_KEYS = ['status', 'startDate', 'endDate'] as const;

export interface ScheduleReportProps {
  endpoint: '/reports/receivable-schedule' | '/reports/payable-schedule';
  /** Must equal the route registry label. */
  title: string;
  description: string;
  /** "Supplier" / "Customer". */
  partyHeader: string;
  caption: string;
  emptyText: string;
  fileName: string;
  summary: (summary: ScheduleSummary | undefined) => ReadonlyArray<SummaryItem>;
}

const daysText = (days: number): string =>
  days < 0
    ? i18n.t('scheduleReport.daysOverdue', { ns: 'reports', count: Math.abs(days) })
    : i18n.t('scheduleReport.daysLeft', { ns: 'reports', count: days });

function StatusCell({ status }: { status: ScheduleStatus }) {
  const { t } = useTranslation('reports');
  const { icon: Icon, labelKey, variant } = STATUS[status];
  return (
    <Badge variant={variant}>
      <Icon className="size-3.5" aria-hidden />
      {t(labelKey)}
    </Badge>
  );
}

const partyName = (invoice: ScheduleInvoice) => invoice.customerName ?? invoice.supplierName;

const DaysCell = ({ days }: { days: number }) => <span className={cn('num', days < 0 && 'text-danger-text')}>{daysText(days)}</span>;

/** The number; on a phone also the columns that are hidden there, so the amount beside it stays in view. */
function InvoiceCell({ invoice }: { invoice: ScheduleInvoice }) {
  const { t } = useTranslation('reports');
  return (
    <>
      <span className="whitespace-nowrap font-mono">{invoice.invoiceNumber}</span>
      <span className="mt-0.5 block space-y-1 sm:hidden" data-testid={`phone-line-${invoice.id}`}>
        <span className="block break-words text-sm">{partyName(invoice)}</span>
        <span className="block font-normal text-muted-foreground">{t('scheduleReport.columns.dueDate')}: {formatDate(invoice.dueDate)}</span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <StatusCell status={invoice.status} />
          <DaysCell days={invoice.daysUntilDue} />
        </span>
      </span>
    </>
  );
}

function useScheduleColumns(partyHeader: string): ColumnDef<ScheduleInvoice>[] {
  const { t } = useTranslation('reports');
  return useMemo<ColumnDef<ScheduleInvoice>[]>(
    () => [
      {
        id: 'invoiceNumber', header: t('scheduleReport.columns.invoiceNumber'), enableSorting: true,
        meta: { phoneFill: true, cellClassName: 'text-xs font-medium' }, cell: ({ row }) => <InvoiceCell invoice={row.original} />,
      },
      { id: 'party', header: partyHeader, enableSorting: true, meta: { hideBelow: 'sm' }, cell: ({ row }) => partyName(row.original) },
      {
        id: 'date', header: t('reportsShared.date'), enableSorting: true, sortDescFirst: true,
        meta: { hideBelow: 'sm', cellClassName: 'whitespace-nowrap text-xs' }, cell: ({ row }) => formatDate(row.original.date),
      },
      {
        id: 'dueDate', header: t('scheduleReport.columns.dueDate'), enableSorting: true,
        meta: { hideBelow: 'sm', cellClassName: 'whitespace-nowrap text-xs' }, cell: ({ row }) => formatDate(row.original.dueDate),
      },
      {
        id: 'outstanding', header: t('scheduleReport.columns.outstanding'), enableSorting: true, sortDescFirst: true,
        meta: { align: 'right', cellClassName: 'num whitespace-nowrap font-medium' }, cell: ({ row }) => formatRupiah(row.original.outstanding, { symbol: false }),
      },
      {
        id: 'timeLeft', header: t('scheduleReport.columns.timeLeft'), enableSorting: false,
        meta: { align: 'right', hideBelow: 'sm', cellClassName: 'num whitespace-nowrap text-xs font-medium' },
        cell: ({ row }) => <DaysCell days={row.original.daysUntilDue} />,
      },
      { id: 'status', header: t('reportsShared.status'), enableSorting: false, meta: { hideBelow: 'sm' }, cell: ({ row }) => <StatusCell status={row.original.status} /> },
    ],
    [partyHeader, t],
  );
}

/** Payable / receivable due-date schedule: searched, filtered and paged by the server. */
export function ScheduleReport({ endpoint, title, description, partyHeader, caption, emptyText, fileName, summary }: ScheduleReportProps) {
  const { t } = useTranslation('reports');
  const list = useListState({ filters: FILTER_KEYS, defaultSort: { id: 'dueDate', desc: false } });
  const columns = useScheduleColumns(partyHeader);
  const query = useQuery({
    queryKey: [endpoint, list.params],
    queryFn: async () => (await api.get<ScheduleResponse>(endpoint, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });

  const exportExcel = () =>
    downloadExcel(`${endpoint}/export`, { ...list.filterParams, ...(list.params.sort ? { sort: list.params.sort } : {}) },
      `${fileName}-${new Date().toISOString().slice(0, 10)}`);

  return (
    <ReportPage
      title={title}
      description={description}
      period={t('scheduleReport.currentPosition')}
      summary={<ReportSummaryCards loading={query.isLoading} failed={query.isError && !query.data} items={summary(query.data?.summary)} />}
      // One page of rows is on screen, so printing the screen would not be the schedule.
      actions={<ExportMenu print={false} disabled={!query.data?.total} onExcel={exportExcel} />}
      filters={
        <FilterBar
          list={list}
          searchPlaceholder={t('scheduleReport.searchPlaceholder')}
          status={{ options: STATUSES.map((value) => ({ value, label: t(STATUS[value].labelKey) })), allLabel: t('scheduleReport.allStatuses') }}
          dateRange={{ label: t('scheduleReport.dueRange') }}
        />
      }
    >
      <DataTable
        {...listTableProps(list, query.data?.total)}
        columns={columns}
        data={query.data?.invoices}
        label={caption}
        itemLabel={t('scheduleReport.itemLabel')}
        getRowId={(row) => row.id}
        loading={query.isLoading}
        fetching={query.isFetching}
        error={query.error}
        onRetry={() => void query.refetch()}
        empty={{ title: emptyText }}
      />
    </ReportPage>
  );
}
