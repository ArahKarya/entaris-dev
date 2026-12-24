/** One run of a repair script: approval, result, undo, and its rows; a row opens its values before and after. */
import type { ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDateTime, formatNumber } from '@/lib/format';
import { useListState } from '@/hooks/useListState';
import { Button } from '@/components/ui/button';
import { DataTable, EmptyState, LoadingState, StatusBadge, listTableProps } from '@/components/shared';
import { REPAIR_RUNS_ENDPOINT, RUN_STATUS_TONE, useClassSummary, type RepairRun, type RepairRunDetail as Detail, type RepairRunRow } from './repairRuns';

/** The approval memo names the first 12 characters of the approval hash. */
const APPROVED_HASH_LENGTH = 12;

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-foreground">{children}</dd>
    </div>
  );
}

const Code = ({ children }: { children: ReactNode }) => <span className="break-all font-mono text-xs">{children}</span>;

function RunFacts({ run }: { run: RepairRun }) {
  const { t } = useTranslation('shell');
  const classSummary = useClassSummary();
  const { undo } = run;
  return (
    <div className="space-y-4 rounded-md border border-border p-4">
      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Item label={t('auditTrail.repairs.detail.startedAt')}>{formatDateTime(run.startedAt)}</Item>
        <Item label={t('auditTrail.repairs.detail.endedAt')}>{run.endedAt ? formatDateTime(run.endedAt) : t('auditTrail.repairs.detail.noEnd')}</Item>
        <Item label={t('auditTrail.repairs.detail.operator')}>{run.operator}</Item>
        <Item label={t('auditTrail.repairs.detail.approvedBy')}>{run.approvedBy}</Item>
        <Item label={t('auditTrail.repairs.detail.approvalRef')}>{run.approvalRef}</Item>
        <Item label={t('auditTrail.repairs.columns.applied')}>{run.applied === null ? '—' : formatNumber(run.applied)}</Item>
        <Item label={t('auditTrail.repairs.columns.classes')}>{classSummary(run.classes)}</Item>
        <Item label={t('auditTrail.repairs.detail.approvalHash')}>
          <Code>
            <strong>{run.approvalHash.slice(0, APPROVED_HASH_LENGTH)}</strong>
            {run.approvalHash.slice(APPROVED_HASH_LENGTH)}
          </Code>
        </Item>
        <Item label={t('auditTrail.repairs.detail.planHash')}><Code>{run.planHash}</Code></Item>
        <Item label={t('auditTrail.repairs.detail.runId')}><Code>{run.runId}</Code></Item>
      </dl>
      {undo && (
        <section aria-labelledby="repair-undo-title" className="space-y-3 border-t border-border pt-4">
          <h3 id="repair-undo-title" className="text-sm font-semibold text-foreground">{t('auditTrail.repairs.detail.undoTitle')}</h3>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Item label={t('auditTrail.repairs.detail.undoAt')}>{formatDateTime(undo.at)}</Item>
            <Item label={t('auditTrail.repairs.detail.operator')}>{undo.operator}</Item>
            <Item label={t('auditTrail.repairs.detail.approvedBy')}>{undo.approvedBy}</Item>
            <Item label={t('auditTrail.repairs.detail.approvalRef')}>{undo.approvalRef}</Item>
            <Item label={t('auditTrail.repairs.detail.undoItems')}>{formatNumber(undo.items)}</Item>
            {undo.left.length > 0 && <Item label={t('auditTrail.repairs.detail.undoLeft')}><Code>{undo.left.join(', ')}</Code></Item>}
          </dl>
        </section>
      )}
    </div>
  );
}

interface RepairRunDetailProps {
  runId: string;
  onBack: () => void;
  onOpenLog: (id: string) => void;
}

export default function RepairRunDetail({ runId, onBack, onOpenLog }: RepairRunDetailProps) {
  const { t } = useTranslation(['shell', 'common']);
  const list = useListState();
  const query = useQuery({
    queryKey: ['audit-logs', 'repair-runs', 'detail', runId, list.page, list.pageSize],
    queryFn: async () =>
      (await api.get<Detail>(`${REPAIR_RUNS_ENDPOINT}/${encodeURIComponent(runId)}`, { params: { page: list.page, limit: list.pageSize } })).data,
    placeholderData: keepPreviousData,
  });
  const run = query.data?.run;
  const notFound = (query.error as { response?: { status?: number } } | null)?.response?.status === 404;

  const columns: ColumnDef<RepairRunRow>[] = [
    {
      id: 'part',
      header: t('auditTrail.repairs.rows.part'),
      cell: ({ row: { original: r } }) => (
        <div className="flex flex-wrap gap-1">
          <StatusBadge label={t(`auditTrail.repairs.rows.parts.${r.part}`)} tone={r.part === 'item' ? 'info' : 'neutral'} />
          {r.part === 'item' && !r.undoKind && <StatusBadge label={t('auditTrail.repairs.rows.noUndo')} tone="warning" />}
        </div>
      ),
    },
    {
      id: 'rowKey',
      header: t('auditTrail.repairs.rows.key'),
      meta: { cellClassName: 'max-w-64 truncate font-mono text-xs' },
      cell: ({ row }) => row.original.rowKey ?? '—',
    },
    {
      id: 'entity',
      header: t('auditTrail.repairs.rows.entity'),
      meta: { hideBelow: 'sm', cellClassName: 'max-w-64' },
      cell: ({ row }) => (
        <div className="min-w-0">
          <p className="truncate text-foreground">{row.original.entityType}</p>
          <p className="truncate font-mono text-xs text-muted-foreground" title={row.original.entityId}>{row.original.entityId}</p>
        </div>
      ),
    },
    {
      id: 'action',
      header: t('auditTrail.repairs.rows.action'),
      meta: { hideBelow: 'md', cellClassName: 'font-mono text-xs' },
      cell: ({ row: { original: r } }) => (r.part === 'decision' ? String((r.newValues as { decision?: string } | null)?.decision ?? '—') : r.action),
    },
  ];

  return (
    <div className="space-y-5">
      <Button variant="outline" size="sm" onClick={onBack}>
        <ArrowLeft aria-hidden />
        {t('auditTrail.repairs.detail.back')}
      </Button>
      {query.isLoading && <LoadingState />}
      {query.isError && !run && (
        <EmptyState
          kind="error"
          title={notFound ? t('auditTrail.repairs.detail.notFound') : t('auditTrail.repairs.detail.loadError')}
          description=""
          action={!notFound && <Button variant="outline" size="sm" onClick={() => query.refetch()}>{t('common:actions.retry')}</Button>}
        />
      )}
      {run && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-mono text-base font-semibold text-foreground">{run.script}</h2>
            <StatusBadge label={t(`auditTrail.repairs.status.${run.status}`)} tone={RUN_STATUS_TONE[run.status]} />
            {run.undo && <StatusBadge label={t('auditTrail.repairs.undone')} tone="neutral" />}
          </div>
          <RunFacts run={run} />
          <section aria-labelledby="repair-rows-title" className="space-y-3">
            <h3 id="repair-rows-title" className="text-sm font-semibold text-foreground">{t('auditTrail.repairs.detail.rowsTitle')}</h3>
            <DataTable
              {...listTableProps(list, query.data?.total)}
              label={t('auditTrail.repairs.rows.tableLabel')}
              itemLabel={t('auditTrail.repairs.rows.itemLabel')}
              columns={columns}
              data={query.data?.data}
              getRowId={(row) => row.id}
              fetching={query.isFetching && query.isPlaceholderData}
              onRowClick={(row) => onOpenLog(row.id)}
              empty={{ title: t('auditTrail.repairs.rows.emptyTitle'), description: t('auditTrail.repairs.rows.emptyDescription') }}
            />
          </section>
        </>
      )}
    </div>
  );
}
