/** The requests to run, undo or close a data repair, newest first; a row opens the list and the decision. */
import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDateTime, formatNumber, formatRupiah } from '@/lib/format';
import { DataTable, StatusBadge } from '@/components/shared';
import RepairApprovalDialog from './RepairApprovalDialog';
import { APPROVAL_TONE, REPAIR_APPROVALS_ENDPOINT, statusKey, type RepairApproval, type RepairApprovalList } from './repairRequests';

/** The newest requests; older ones stay in the history of the runs below. */
const SHOWN = 100;

export default function RepairApprovals() {
  const { t } = useTranslation('yearRepair');
  const [openId, setOpenId] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['audit-logs', 'repair-approvals'],
    queryFn: async () => (await api.get<RepairApprovalList>(REPAIR_APPROVALS_ENDPOINT, { params: { page: 1, limit: SHOWN } })).data,
    placeholderData: keepPreviousData,
  });

  const columns: ColumnDef<RepairApproval>[] = [
    { id: 'requestedAt', header: t('approvals.columns.requestedAt'), meta: { cellClassName: 'num whitespace-nowrap', hideBelow: 'md' }, cell: ({ row }) => formatDateTime(row.original.requestedAt) },
    {
      id: 'script',
      header: t('approvals.columns.script'),
      cell: ({ row }) => (
        <div>
          <p className="font-mono text-xs">{row.original.script}</p>
          <p className="text-xs text-muted-foreground">{t(`approvals.action.${row.original.action}`)}</p>
        </div>
      ),
    },
    { id: 'summary', header: t('approvals.columns.summary'), meta: { hideBelow: 'lg' }, cell: ({ row }) => row.original.summary },
    { id: 'rows', header: t('approvals.columns.rows'), meta: { align: 'right', hideBelow: 'sm' }, cell: ({ row }) => formatNumber(row.original.rowCount) },
    { id: 'amount', header: t('approvals.columns.amount'), meta: { align: 'right', hideBelow: 'md' }, cell: ({ row }) => (row.original.totalAmount === null ? '—' : formatRupiah(row.original.totalAmount)) },
    {
      id: 'status',
      header: t('approvals.columns.status'),
      cell: ({ row }) => <StatusBadge label={t(`approvals.status.${statusKey(row.original)}`)} tone={APPROVAL_TONE[statusKey(row.original)]} />,
    },
    { id: 'memo', header: t('approvals.columns.memo'), meta: { hideBelow: 'md' }, cell: ({ row }) => row.original.memoNumber ?? '—' },
  ];

  return (
    <section aria-labelledby="repair-approvals-title" className="space-y-3">
      <div>
        <h2 id="repair-approvals-title" className="text-base font-semibold text-foreground">{t('approvals.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('approvals.description')}</p>
      </div>
      <DataTable
        label={t('approvals.tableLabel')}
        itemLabel={t('approvals.itemLabel')}
        columns={columns}
        data={query.data?.data}
        getRowId={(row) => row.id}
        loading={query.isLoading}
        error={query.error}
        onRetry={() => query.refetch()}
        onRowClick={(row) => setOpenId(row.id)}
        pageSize={10}
        empty={{ title: t('approvals.emptyTitle'), description: t('approvals.emptyDescription') }}
      />
      {openId && <RepairApprovalDialog id={openId} onClose={() => setOpenId(null)} />}
    </section>
  );
}
