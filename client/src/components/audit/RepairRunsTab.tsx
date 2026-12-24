/**
 * Data repair history (tab of /audit): runs of the repair scripts with their approval and undo, and the
 * older scripts without a run. ?run=<id> opens one run. Read-only: repairs start, are approved and are
 * undone outside the app.
 */
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDateTime, formatNumber } from '@/lib/format';
import { LIST_PARAM, useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { DataTable, StatusBadge, listTableProps } from '@/components/shared';
import RepairRunDetail from './RepairRunDetail';
import { REPAIR_RUNS_ENDPOINT, RUN_STATUS_TONE, useClassSummary, type LegacyRepair, type RepairRun, type RepairRunList } from './repairRuns';

const RUN_PARAM = 'run';

interface RepairRunsTabProps {
  /** Opens one audit entry with its values before and after. */
  onOpenLog: (id: string) => void;
  /** Shows the audit entries of an older script. */
  onOpenAction: (action: string) => void;
}

export default function RepairRunsTab({ onOpenLog, onOpenAction }: RepairRunsTabProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const runId = searchParams.get(RUN_PARAM);
  const openRun = (id: string | null) =>
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete(LIST_PARAM.page);
      if (id) next.set(RUN_PARAM, id);
      else next.delete(RUN_PARAM);
      return next;
    });
  return runId ? (
    <RepairRunDetail key={runId} runId={runId} onBack={() => openRun(null)} onOpenLog={onOpenLog} />
  ) : (
    <RepairRunLists onOpenRun={openRun} onOpenAction={onOpenAction} />
  );
}

function RepairRunLists({ onOpenRun, onOpenAction }: { onOpenRun: (id: string) => void; onOpenAction: (action: string) => void }) {
  const { t } = useTranslation('shell');
  const list = useListState();
  const [density, setDensity] = useTableDensity();
  const classSummary = useClassSummary();
  const query = useQuery({
    queryKey: ['audit-logs', 'repair-runs', list.page, list.pageSize],
    queryFn: async () => (await api.get<RepairRunList>(REPAIR_RUNS_ENDPOINT, { params: { page: list.page, limit: list.pageSize } })).data,
    placeholderData: keepPreviousData,
  });

  const columns: ColumnDef<RepairRun>[] = [
    {
      id: 'startedAt',
      header: t('auditTrail.repairs.columns.startedAt'),
      meta: { cellClassName: 'num whitespace-nowrap' },
      cell: ({ row }) => <time dateTime={row.original.startedAt}>{formatDateTime(row.original.startedAt)}</time>,
    },
    {
      id: 'script',
      header: t('auditTrail.repairs.columns.script'),
      meta: { cellClassName: 'font-mono text-xs' },
      cell: ({ row }) => row.original.script,
    },
    {
      id: 'status',
      header: t('auditTrail.repairs.columns.status'),
      cell: ({ row: { original: run } }) => (
        <div className="flex flex-wrap gap-1">
          <StatusBadge label={t(`auditTrail.repairs.status.${run.status}`)} tone={RUN_STATUS_TONE[run.status]} />
          {run.undo && <StatusBadge label={t('auditTrail.repairs.undone')} tone="neutral" />}
        </div>
      ),
    },
    {
      id: 'applied',
      header: t('auditTrail.repairs.columns.applied'),
      meta: { align: 'right' },
      cell: ({ row }) => (row.original.applied === null ? '—' : formatNumber(row.original.applied)),
    },
    {
      id: 'classes',
      header: t('auditTrail.repairs.columns.classes'),
      meta: { hideBelow: 'xl', cellClassName: 'text-xs text-muted-foreground' },
      cell: ({ row }) => classSummary(row.original.classes),
    },
    {
      id: 'approval',
      header: t('auditTrail.repairs.columns.approval'),
      meta: { hideBelow: 'md' },
      cell: ({ row }) => (
        <div>
          <p className="text-foreground">{row.original.approvedBy}</p>
          <p className="text-xs text-muted-foreground">{row.original.approvalRef}</p>
        </div>
      ),
    },
    {
      id: 'operator',
      header: t('auditTrail.repairs.columns.operator'),
      meta: { hideBelow: 'lg' },
      cell: ({ row }) => row.original.operator,
    },
  ];

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">{t('auditTrail.repairs.description')}</p>
      <DataTable
        {...listTableProps(list, query.data?.total)}
        label={t('auditTrail.repairs.tableLabel')}
        itemLabel={t('auditTrail.repairs.itemLabel')}
        columns={columns}
        data={query.data?.data}
        getRowId={(run) => run.runId}
        loading={query.isLoading}
        fetching={query.isFetching && query.isPlaceholderData}
        error={query.error}
        onRetry={() => query.refetch()}
        onRowClick={(run) => onOpenRun(run.runId)}
        density={density}
        onDensityChange={setDensity}
        empty={{ title: t('auditTrail.repairs.emptyTitle'), description: t('auditTrail.repairs.emptyDescription') }}
      />
      {!!query.data?.legacy.length && <LegacyRepairs rows={query.data.legacy} onOpenAction={onOpenAction} />}
    </div>
  );
}

function LegacyRepairs({ rows, onOpenAction }: { rows: LegacyRepair[]; onOpenAction: (action: string) => void }) {
  const { t } = useTranslation('shell');
  const columns = useMemo<ColumnDef<LegacyRepair>[]>(
    () => [
      { id: 'script', header: t('auditTrail.repairs.columns.script'), meta: { cellClassName: 'font-mono text-xs' }, cell: ({ row }) => row.original.script },
      { id: 'rows', header: t('auditTrail.repairs.legacy.rows'), meta: { align: 'right' }, cell: ({ row }) => formatNumber(row.original.rows) },
      {
        id: 'lastAt',
        header: t('auditTrail.repairs.legacy.lastAt'),
        meta: { hideBelow: 'sm', cellClassName: 'num whitespace-nowrap' },
        cell: ({ row }) => formatDateTime(row.original.lastAt),
      },
      {
        id: 'approvedBy',
        header: t('auditTrail.repairs.legacy.approvedBy'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => row.original.approvedBy.join(', ') || '—',
      },
    ],
    [t],
  );
  return (
    <section aria-labelledby="legacy-repairs-title" className="space-y-3">
      <div>
        <h2 id="legacy-repairs-title" className="text-base font-semibold text-foreground">{t('auditTrail.repairs.legacy.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('auditTrail.repairs.legacy.description')}</p>
      </div>
      <DataTable
        label={t('auditTrail.repairs.legacy.tableLabel')}
        columns={columns}
        data={rows}
        getRowId={(row) => `${row.script} ${row.action}`}
        onRowClick={(row) => onOpenAction(row.action)}
        pageSize={25}
      />
    </section>
  );
}
