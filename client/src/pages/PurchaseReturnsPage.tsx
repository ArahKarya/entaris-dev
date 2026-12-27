/**
 * Retur Pembelian (/purchase-returns, E5-R15): returns to a Supplier from a purchase invoice or an
 * STT. A row opens its detail (lines + journal); cancel needs doc.cancel on top of module edit.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { Ban, Eye, Plus } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { cap, can } from '@/lib/permissions';
import { formatDate, formatRupiah, toNumber } from '@/lib/format';
import { statusOptions } from '@/lib/status';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import {
  ConfirmDialog,
  DataTable,
  FilterBar,
  PageHeader,
  PartyFilter,
  RowActions,
  StatusBadge,
  listTableProps,
  type Paginated,
} from '@/components/shared';
import PurchaseReturnModal from '@/components/PurchaseReturnModal';
import { PurchaseReturnDetailDrawer } from '@/components/purchase/PurchaseReturnDetailDrawer';
import { returnTotal } from '@/components/purchase/purchase-return-lines';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

type Money = string | number;

interface PurchaseReturnRow {
  id: string;
  returnNumber: string;
  date: string;
  status: string;
  apReducedAmount: Money;
  accrualReducedAmount: Money;
  creditCreatedAmount: Money;
  reason?: string | null;
  supplier?: { id: string; name: string } | null;
  purchaseInvoice?: { id: string; invoiceNumber: string } | null;
  goodsReceipt?: { id: string; sttNumber: string } | null;
}

interface CancelTarget {
  id: string;
  returnNumber: string;
}

const ENDPOINT = '/purchase/returns';
const FILTER_KEYS = ['status', 'partyId', 'startDate', 'endDate'] as const;
const STATUS_VALUES = ['Submitted', 'Cancelled'];

const withUnit = (label: string) => (
  <>
    {label} <span className="normal-case">(Rp)</span>
  </>
);

const num = (v: Money | null | undefined) => toNumber(v ?? 0) ?? 0;
const money = (n: number) => formatRupiah(n, { symbol: false });

function Amount({ value, strong = false }: { value: number; strong?: boolean }) {
  if (value === 0) return <span className="text-muted-foreground">{money(0)}</span>;
  return <span className={strong ? 'font-medium text-foreground' : 'text-foreground'}>{money(value)}</span>;
}

function errorMessage(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : fallback;
}

export default function PurchaseReturnsPage() {
  const { t } = useTranslation('purchasing');
  const statusFilter = statusOptions(STATUS_VALUES, 'purchase_return');
  const queryClient = useQueryClient();
  const list = useListState({ filters: FILTER_KEYS, defaultSort: { id: 'date', desc: true } });
  const [density, setDensity] = useTableDensity();
  const [modalOpen, setModalOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<CancelTarget | null>(null);

  const canCreate = can('purchase_return', 'edit');
  const canCancel = canCreate && cap('doc.cancel');

  const returnsQuery = useQuery({
    queryKey: ['purchase-returns', 'list', list.params],
    queryFn: async () => (await api.get<Paginated<PurchaseReturnRow>>(ENDPOINT, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });

  const { key: idempotencyKey } = useIdempotencyKey(cancelTarget?.id ?? null);
  const cancelMutation = useMutation({
    mutationFn: async ({ id, reason }: CancelTarget & { reason: string }) => api.post(`${ENDPOINT}/${id}/cancel`, { reason }, { idempotencyKey }),
    onSuccess: () => {
      for (const key of ['purchase-returns', 'purchase-invoices', 'goods-receipts', 'goods-receipt-detail', 'vendor-deposits', 'inventory-items', 'stock-movements']) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      toast.success(t('purchaseReturnList.toast.cancelled'));
      setCancelTarget(null);
    },
    onError: (err: unknown) => toast.error(errorMessage(err, t('purchaseReturnList.toast.cancelFailed'))),
  });
  const { isPending: cancelling } = cancelMutation;

  const columns = useMemo<ColumnDef<PurchaseReturnRow>[]>(() => [
    {
      id: 'returnNumber',
      header: t('purchaseReturnList.columns.number'),
      enableSorting: true,
      sortDescFirst: true,
      cell: ({ row }) => (
        <div className="flex flex-col items-start gap-0.5">
          <span className="num font-mono text-xs font-medium text-foreground">{row.original.returnNumber}</span>
          {/* Mobile: supplier + date stacked here because their columns are hidden. */}
          <span className="max-w-[8.25rem] truncate text-sm font-medium text-foreground sm:hidden">{row.original.supplier?.name ?? '—'}</span>
          <span className="num text-xs text-muted-foreground md:hidden">{formatDate(row.original.date)}</span>
        </div>
      ),
    },
    {
      id: 'date',
      header: t('purchaseReturnList.columns.date'),
      enableSorting: true,
      sortDescFirst: true,
      meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
      cell: ({ row }) => formatDate(row.original.date),
    },
    {
      id: 'supplier',
      header: t('purchaseReturnList.columns.supplier'),
      enableSorting: true,
      meta: { hideBelow: 'sm', cellClassName: 'min-w-40 max-w-56 2xl:max-w-72' },
      cell: ({ row }) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-foreground">{row.original.supplier?.name ?? '—'}</p>
          {row.original.reason && (
            <p className="truncate text-xs text-muted-foreground group-data-[density=compact]/table:hidden">{row.original.reason}</p>
          )}
        </div>
      ),
    },
    {
      id: 'source',
      header: t('purchaseReturnList.columns.source'),
      meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap font-mono text-xs' },
      cell: ({ row }) => row.original.purchaseInvoice?.invoiceNumber ?? row.original.goodsReceipt?.sttNumber ?? '—',
    },
    {
      id: 'total',
      header: () => withUnit(t('purchaseReturnList.columns.total')),
      meta: { align: 'right' },
      cell: ({ row }) => (
        <div className="flex flex-col items-end gap-1">
          <Amount value={returnTotal(row.original)} strong />
          <StatusBadge status={row.original.status} docType="purchase_return" className="sm:hidden" />
        </div>
      ),
    },
    {
      id: 'apReduced',
      header: () => withUnit(t('purchaseReturnList.columns.apReduced')),
      meta: { align: 'right', hideBelow: 'lg' },
      cell: ({ row }) => <Amount value={num(row.original.apReducedAmount) + num(row.original.accrualReducedAmount)} />,
    },
    {
      id: 'credit',
      header: () => withUnit(t('purchaseReturnList.columns.credit')),
      meta: { align: 'right', hideBelow: 'lg' },
      cell: ({ row }) => <Amount value={num(row.original.creditCreatedAmount)} />,
    },
    {
      id: 'status',
      header: t('purchaseReturnList.columns.status'),
      meta: { hideBelow: 'sm' },
      cell: ({ row }) => <StatusBadge status={row.original.status} docType="purchase_return" />,
    },
    {
      id: 'actions',
      header: () => <span className="sr-only">{t('purchaseReturnList.columns.actions')}</span>,
      meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
      cell: ({ row }) => {
        const r = row.original;
        return (
          <RowActions
            label={t('purchaseReturnList.rowActions', { number: r.returnNumber })}
            actions={[
              { label: t('purchaseReturnList.actions.view'), icon: Eye, onSelect: () => setDetailId(r.id) },
              {
                label: t('purchaseReturnList.actions.cancel'),
                icon: Ban,
                tone: 'danger',
                hidden: !canCancel || r.status !== 'Submitted',
                disabled: cancelling,
                onSelect: () => setCancelTarget({ id: r.id, returnNumber: r.returnNumber }),
              },
            ]}
          />
        );
      },
    },
  ], [canCancel, cancelling, t]);

  return (
    <div className="space-y-5 pb-8">
      <PageHeader
        title={t('purchaseReturnList.title')}
        description={t('purchaseReturnList.description')}
        actions={canCreate && (
          <Button onClick={() => setModalOpen(true)}>
            <Plus aria-hidden />
            {t('purchaseReturnList.create')}
          </Button>
        )}
      />

      <div className="space-y-3">
        <FilterBar
          list={list}
          searchLabel={t('purchaseReturnList.searchLabel')}
          searchPlaceholder={t('purchaseReturnList.searchPlaceholder')}
          status={{ options: statusFilter }}
          dateRange
        >
          <PartyFilter partyType="Supplier" value={list.filters.partyId} onChange={(v) => list.setFilter('partyId', v)} />
        </FilterBar>

        <DataTable
          {...listTableProps(list, returnsQuery.data?.total)}
          label={t('purchaseReturnList.tableLabel')}
          itemLabel={t('purchaseReturnList.itemLabel')}
          columns={columns}
          data={returnsQuery.data?.data}
          getRowId={(row) => row.id}
          onRowClick={(row) => setDetailId(row.id)}
          loading={returnsQuery.isLoading}
          fetching={returnsQuery.isFetching && returnsQuery.isPlaceholderData}
          error={returnsQuery.error}
          onRetry={() => returnsQuery.refetch()}
          density={density}
          onDensityChange={setDensity}
          empty={{
            title: t('purchaseReturnList.empty.title'),
            description: t('purchaseReturnList.empty.description'),
            action: canCreate ? (
              <Button size="sm" onClick={() => setModalOpen(true)}>
                <Plus aria-hidden />
                {t('purchaseReturnList.empty.action')}
              </Button>
            ) : undefined,
          }}
        />
      </div>

      <PurchaseReturnModal open={modalOpen} onClose={() => setModalOpen(false)} />
      <PurchaseReturnDetailDrawer
        returnId={detailId}
        onClose={() => setDetailId(null)}
        onCancel={canCancel ? (r) => setCancelTarget({ id: r.id, returnNumber: r.returnNumber }) : undefined}
      />
      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => !open && setCancelTarget(null)}
        tone="danger"
        title={t('purchaseReturnList.confirm.title', { number: cancelTarget?.returnNumber ?? '' })}
        description={t('purchaseReturnList.confirm.description')}
        confirmLabel={t('purchaseReturnList.confirm.confirm')}
        cancelLabel={t('purchaseReturnList.confirm.cancel')}
        loading={cancelling}
        requireReason={{ label: t('purchaseReturnList.confirm.reasonLabel'), placeholder: t('purchaseReturnList.confirm.reasonPlaceholder') }}
        onConfirm={(reason) => (cancelTarget ? cancelMutation.mutateAsync({ ...cancelTarget, reason: reason ?? '' }) : undefined)}
      />
    </div>
  );
}
