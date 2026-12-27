/** Bank reconciliation sessions (/reconciliation); ?recon=<id> opens the matching workspace. */
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { Eye, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { useCashAccounts } from '@/hooks/useCashAccounts';
import { formatDate, formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { statusOptions } from '@/lib/status';
import { can } from '@/lib/permissions';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import {
  ComboboxFilter,
  ConfirmDialog,
  DataTable,
  FilterBar,
  PageHeader,
  RowActions,
  StatusBadge,
  listTableProps,
  type Paginated,
} from '@/components/shared';
import ReconciliationModal from '@/components/ReconciliationModal';
import { ReconciliationWorkspace } from '@/components/reconciliation/ReconciliationWorkspace';

type Money = number | string;

interface ReconciliationRow {
  id: string;
  accountId: string;
  account: { id: string; name: string; accountNumber: string; balance: Money };
  statementDate: string;
  statementBalance: Money;
  bookBalance: Money;
  status: string;
  notes: string | null;
  _count?: { items: number };
  matchedCount?: number;
  createdAt: string;
}

const ENDPOINT = '/reconciliation';
const FILTER_KEYS = ['status', 'accountId', 'startDate', 'endDate'] as const;
const STATUS_FILTER = statusOptions(['Draft', 'Completed']);
const RECON_PARAM = 'recon';

const withUnit = (label: string) => (
  <>
    {label} <span className="normal-case">(Rp)</span>
  </>
);
const num = (v: Money | null | undefined) => toNumber(v) ?? 0;
const money = (v: Money | null | undefined) => formatRupiah(v, { symbol: false });
const statementLessBook = (r: ReconciliationRow) => num(r.statementBalance) - num(r.bookBalance);
const errorMessage = (e: unknown, fallback: string) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;

export const BankReconciliation = () => {
  const { t } = useTranslation('finance');
  const queryClient = useQueryClient();
  const list = useListState({ filters: FILTER_KEYS, defaultSort: { id: 'statementDate', desc: true } });
  const [density, setDensity] = useTableDensity();
  const [searchParams, setSearchParams] = useSearchParams();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ReconciliationRow | null>(null);
  const canEdit = can('reconciliation', 'edit');
  const selectedId = searchParams.get(RECON_PARAM);

  const openWorkspace = (id: string) =>
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set(RECON_PARAM, id);
      return next;
    });
  const closeWorkspace = () =>
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete(RECON_PARAM);
      return next;
    });

  const listQuery = useQuery({
    queryKey: ['reconciliations', 'list', list.params],
    queryFn: async () => (await api.get<Paginated<ReconciliationRow>>(ENDPOINT, { params: list.params })).data,
    placeholderData: keepPreviousData,
    enabled: !selectedId,
  });

  const accountsQuery = useCashAccounts();
  const accountOptions = useMemo(
    () => (accountsQuery.data ?? []).map((a) => ({ value: a.id, label: a.name, hint: a.accountNumber })),
    [accountsQuery.data],
  );

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => api.delete(`${ENDPOINT}/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['reconciliations'] });
      toast.success(t('bankReconciliation.toast.deleted'));
    },
    onError: (e) => toast.error(errorMessage(e, t('bankReconciliation.toast.deleteFailed'))),
  });

  const columns = useMemo<ColumnDef<ReconciliationRow>[]>(
    () => [
      {
        id: 'account',
        header: t('bankReconciliation.columns.account'),
        enableSorting: true,
        meta: { cellClassName: 'max-w-56 sm:min-w-40 2xl:max-w-72' },
        cell: ({ row }) => (
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">{row.original.account.name}</p>
            <p className="num truncate font-mono text-xs text-muted-foreground">
              {row.original.account.accountNumber}
              {/* Mobile: statement date stacked here because its column is hidden. */}
              <span className="max-sm:block md:hidden"><span className="max-sm:hidden"> · </span>{formatDate(row.original.statementDate)}</span>
            </p>
          </div>
        ),
      },
      {
        id: 'statementDate',
        header: t('bankReconciliation.columns.statementDate'),
        enableSorting: true,
        sortDescFirst: true,
        meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
        cell: ({ row }) => formatDate(row.original.statementDate),
      },
      {
        id: 'bookBalance',
        header: () => withUnit(t('bankReconciliation.columns.bookBalance')),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right', hideBelow: 'lg' },
        cell: ({ row }) => money(row.original.bookBalance),
      },
      {
        id: 'statementBalance',
        header: () => withUnit(t('bankReconciliation.columns.statementBalance')),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right', hideBelow: 'sm' },
        cell: ({ row }) => money(row.original.statementBalance),
      },
      {
        id: 'difference',
        header: () => withUnit(t('bankReconciliation.columns.difference')),
        meta: { align: 'right', headerClassName: 'max-sm:whitespace-normal' },
        // Statement - book only: the reconciliation's difference also counts the unmatched lines and
        // entries, so this column does not say whether a row balances (the workspace does).
        cell: ({ row }) => {
          const gap = statementLessBook(row.original);
          return (
            <div className="flex flex-col items-end gap-1">
              <span className="font-medium text-foreground">{money(gap)}</span>
              {/* Mobile: status stacked here because its column is hidden. */}
              <StatusBadge status={row.original.status} className="sm:hidden" />
            </div>
          );
        },
      },
      {
        id: 'items',
        header: t('bankReconciliation.columns.matched'),
        meta: { align: 'right', hideBelow: 'xl', cellClassName: 'text-muted-foreground' },
        cell: ({ row }) =>
          `${formatNumber(row.original.matchedCount ?? 0)} / ${formatNumber(row.original._count?.items ?? 0)}`,
      },
      {
        id: 'status',
        header: t('bankReconciliation.columns.status'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('bankReconciliation.columns.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => {
          const r = row.original;
          return (
            <RowActions
              label={t('bankReconciliation.rowActions', { account: r.account.name, date: formatDate(r.statementDate) })}
              actions={[
                {
                  label: r.status === 'Draft' && canEdit ? t('bankReconciliation.actions.open') : t('bankReconciliation.actions.view'),
                  icon: Eye,
                  onSelect: () => openWorkspace(r.id),
                },
                {
                  label: t('bankReconciliation.actions.delete'),
                  icon: Trash2,
                  tone: 'danger',
                  hidden: !canEdit || r.status !== 'Draft',
                  onSelect: () => setConfirmDelete(r),
                },
              ]}
            />
          );
        },
      },
    ],
    // openWorkspace only wraps the stable setSearchParams.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canEdit, t],
  );

  if (selectedId) {
    return <ReconciliationWorkspace id={selectedId} canEdit={canEdit} onBack={closeWorkspace} />;
  }

  return (
    <div className="space-y-5 pb-8">
      <PageHeader
        title={t('bankReconciliation.title')}
        description={t('bankReconciliation.description')}
        actions={
          canEdit && (
            <Button onClick={() => setIsModalOpen(true)}>
              <Plus aria-hidden />
              {t('bankReconciliation.create')}
            </Button>
          )
        }
      />

      <div className="space-y-3">
        <FilterBar
          list={list}
          searchLabel={t('bankReconciliation.filters.searchLabel')}
          searchPlaceholder={t('bankReconciliation.filters.searchPlaceholder')}
          status={{ options: STATUS_FILTER }}
          dateRange={{ label: t('bankReconciliation.filters.dateRange') }}
        >
          <ComboboxFilter
            label={t('bankReconciliation.filters.account')}
            allLabel={t('bankReconciliation.filters.allAccounts')}
            searchPlaceholder={t('bankReconciliation.filters.accountSearch')}
            value={list.filters.accountId}
            onChange={(v) => list.setFilter('accountId', v)}
            options={accountOptions}
            loading={accountsQuery.isLoading}
            className="w-[calc(50%-0.25rem)] sm:w-52"
          />
        </FilterBar>

        <DataTable
          {...listTableProps(list, listQuery.data?.total)}
          label={t('bankReconciliation.table.label')}
          itemLabel={t('bankReconciliation.table.itemLabel')}
          columns={columns}
          data={listQuery.data?.data}
          getRowId={(row) => row.id}
          loading={listQuery.isLoading}
          fetching={listQuery.isFetching && listQuery.isPlaceholderData}
          error={listQuery.error}
          onRetry={() => listQuery.refetch()}
          onRowClick={(row) => openWorkspace(row.id)}
          density={density}
          onDensityChange={setDensity}
          empty={{
            title: t('bankReconciliation.empty.title'),
            description: t('bankReconciliation.empty.description'),
            action: canEdit ? (
              <Button size="sm" onClick={() => setIsModalOpen(true)}>
                <Plus aria-hidden />
                {t('bankReconciliation.empty.action')}
              </Button>
            ) : undefined,
          }}
        />
      </div>

      <ReconciliationModal isOpen={isModalOpen} onClose={() => setIsModalOpen(false)} />

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
        title={t('bankReconciliation.deleteDialog.title')}
        description={t('bankReconciliation.deleteDialog.description')}
        confirmLabel={t('bankReconciliation.deleteDialog.confirm')}
        tone="danger"
        onConfirm={() => {
          if (confirmDelete) deleteMutation.mutate(confirmDelete.id);
          setConfirmDelete(null);
        }}
      />
    </div>
  );
};
