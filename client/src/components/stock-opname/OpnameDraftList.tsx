/** Stock opname → tab "Draf" (?tab=drafts): counts not posted yet, over GET /stock-opname/drafts. */
import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { Eye, Pencil, RotateCcw, Trash2, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatNumber } from '@/lib/format';
import { statusOptions } from '@/lib/status';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import {
  ComboboxFilter, ConfirmDialog, DataTable, DocumentLink, RowActions, StatusBadge, listTableProps, type Paginated,
} from '@/components/shared';
import type { OpnameDraft } from './opnameDraftCount';
import { OpnameRequestNotice } from './OpnameRequestNotice';
import { ViaAiraLabel } from './ViaAiraLabel';

type DraftRow = Omit<OpnameDraft, 'items'> & { jumlahBaris: number };

const DRAFTS = '/stock-opname/drafts';
const FILTER_KEYS = ['status', 'warehouseId'] as const;

interface Props {
  canEdit: boolean;
  warehouses: { options: { value: string; label: string; hint?: string }[]; loading: boolean };
  onOpen: (id: string) => void;
  onChanged: () => void;
}

export function OpnameDraftList({ canEdit, warehouses, onOpen, onChanged }: Props) {
  const { t } = useTranslation('inventory');
  const { t: tk } = useTranslation('consignment');
  const list = useListState({ filters: FILTER_KEYS });
  const [density, setDensity] = useTableDensity();
  const [discarding, setDiscarding] = useState<DraftRow | null>(null);

  const query = useQuery({
    queryKey: ['stock-opname', 'drafts', list.params],
    queryFn: async () => (await api.get<Paginated<DraftRow>>(DRAFTS, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });

  /** A refusal means that the row is out of date, so the list reloads either way. */
  const change = async (request: () => Promise<unknown>, done: string) => {
    try {
      await request();
      toast.success(done);
    } catch (err) {
      toast.error((err as { response?: { data?: { error?: string } } }).response?.data?.error || t('opnameDraft.toast.saveFailed'));
    }
    onChanged();
  };

  const columns = useMemo<ColumnDef<DraftRow>[]>(() => [
    {
      id: 'draftNumber',
      header: t('opnameDraft.columns.number'),
      cell: ({ row: { original: d } }) => (
        <div className="flex flex-col items-start gap-0.5">
          <DocumentLink onClick={() => onOpen(d.id)}>{d.draftNumber}</DocumentLink>
          {/* Phones: date, warehouse and line count stacked here because their columns are hidden. */}
          <span className="text-xs text-muted-foreground md:hidden">{formatDate(d.date)} · {t('opnameDraft.lineCount', { count: d.jumlahBaris })}</span>
          <span className="max-w-44 truncate text-xs text-muted-foreground sm:hidden">{d.warehouse.name}</span>
          {d.ownerParty && <span className="max-w-56 truncate text-xs text-muted-foreground">{tk('count.of', { name: d.ownerParty.name })}</span>}
          {d.lewatAira && <ViaAiraLabel />}
          {d.status === 'Draft' && d.lastError && (
            <span className="flex max-w-56 items-start gap-1 text-xs break-words text-warning-text">
              <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
              <span className="line-clamp-2">{d.lastError}</span>
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'date',
      header: t('opnameDraft.columns.date'),
      meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
      cell: ({ row }) => formatDate(row.original.date),
    },
    {
      id: 'warehouse',
      header: t('opnameDraft.columns.warehouse'),
      meta: { hideBelow: 'sm', cellClassName: 'max-w-56' },
      cell: ({ row }) => <span className="block truncate text-foreground">{row.original.warehouse.name}</span>,
    },
    {
      id: 'lines',
      header: t('opnameDraft.columns.lines'),
      meta: { align: 'right', hideBelow: 'md' },
      cell: ({ row }) => formatNumber(row.original.jumlahBaris),
    },
    {
      id: 'updatedBy',
      header: t('opnameDraft.columns.updatedBy'),
      meta: { hideBelow: 'lg', cellClassName: 'text-muted-foreground' },
      cell: ({ row }) => row.original.updatedBy ?? row.original.createdBy ?? '—',
    },
    {
      id: 'status',
      header: t('opnameDraft.columns.status'),
      cell: ({ row }) => (
        <div className="max-w-56 space-y-0.5">
          <StatusBadge status={row.original.status} docType="stock_opname_draft" />
          <OpnameRequestNotice draft={row.original} />
        </div>
      ),
    },
    {
      id: 'actions',
      header: () => <span className="sr-only">{t('opnameDraft.columns.actions')}</span>,
      meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
      cell: ({ row: { original: d } }) => {
        const open = canEdit && d.status === 'Draft';
        return (
          <RowActions
            label={t('stockOpnamePage.rowActions.label', { number: d.draftNumber })}
            actions={[
              { label: t(open ? 'opnameDraft.actions.continue' : 'opnameDraft.actions.view'), icon: open ? Pencil : Eye, onSelect: () => onOpen(d.id) },
              {
                label: t('opnameDraft.actions.reopen'), icon: RotateCcw, hidden: !canEdit || d.status !== 'Discarded',
                onSelect: () => void change(() => api.patch(`${DRAFTS}/${d.id}`, { versi: d.versi, bukaLagi: true }), t('opnameDraft.toast.reopened')),
              },
              { label: t('opnameDraft.actions.discard'), icon: Trash2, tone: 'danger', hidden: !open, onSelect: () => setDiscarding(d) },
            ]}
          />
        );
      },
    },
    // `change` only wraps stable setters and onChanged.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [canEdit, onOpen, t, tk]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t('opnameDraft.listInfo')}</p>
      <div className="flex flex-wrap gap-2">
        <ComboboxFilter
          label={t('opnameDraft.columns.status')}
          allLabel={t('opnameDraft.allStatuses')}
          value={list.filters.status}
          onChange={(v) => list.setFilter('status', v)}
          options={statusOptions(['Draft', 'Posted', 'Discarded'], 'stock_opname_draft')}
          className="w-full sm:w-52"
        />
        <ComboboxFilter
          label={t('stockOpnamePage.filters.warehouse')}
          allLabel={t('stockOpnamePage.filters.allWarehouses')}
          searchPlaceholder={t('stockOpnamePage.filters.searchWarehouse')}
          value={list.filters.warehouseId}
          onChange={(v) => list.setFilter('warehouseId', v)}
          options={warehouses.options}
          loading={warehouses.loading}
          className="w-full sm:w-52"
        />
      </div>
      <DataTable
        {...listTableProps(list, query.data?.total)}
        label={t('opnameDraft.tableLabel')}
        itemLabel={t('opnameDraft.itemLabel')}
        columns={columns}
        data={query.data?.data}
        getRowId={(row) => row.id}
        loading={query.isLoading}
        fetching={query.isFetching && query.isPlaceholderData}
        error={query.error}
        onRetry={() => query.refetch()}
        onRowClick={(row) => onOpen(row.id)}
        density={density}
        onDensityChange={setDensity}
        empty={{ title: t('opnameDraft.empty.title'), description: t('opnameDraft.empty.description') }}
      />
      <ConfirmDialog
        open={!!discarding}
        onOpenChange={(open) => !open && setDiscarding(null)}
        title={t('opnameDraft.discardDialog.title', { number: discarding?.draftNumber ?? '' })}
        description={t('opnameDraft.discardDialog.message')}
        tone="danger"
        confirmLabel={t('opnameDraft.actions.discard')}
        onConfirm={async () => {
          if (!discarding) return;
          await change(() => api.delete(`${DRAFTS}/${discarding.id}`, { params: { versi: discarding.versi } }), t('opnameDraft.toast.discarded'));
          setDiscarding(null);
        }}
      />
    </div>
  );
}
