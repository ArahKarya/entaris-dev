/** Tab Kelebihan Bayar of the payments page: overpayments that wait for a decision, and the decisions in force. */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { Eye, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { can, cap } from '@/lib/permissions';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { useListState } from '@/hooks/useListState';
import { SelectFilter } from '@/components/inventory/filters';
import { ConfirmDialog, DataTable, DocumentLink, FilterBar, RowActions, listTableProps, type Paginated } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import PaymentDetailDrawer from '@/components/PaymentDetailDrawer';
import type { DecidedRest, OpenRest, RestPayment } from './overpayment';
import { refreshPayments } from './refreshPayments';
import { RestDecisionDialog } from './RestDecisionDialog';

const ENDPOINT = '/payments/rests';
const REST_FILTERS = ['view', 'side'] as const;

type ApiError = { response?: { data?: { error?: string } } };
type Listed<T> = Paginated<T> & { totalAmount: string };

function useRests<T>(status: 'open' | 'decided', params: object, enabled: boolean) {
  return useQuery({
    queryKey: ['payments', 'rests', status, params],
    queryFn: async () => (await api.get<Listed<T>>(ENDPOINT, { params: { ...params, status } })).data,
    placeholderData: keepPreviousData,
    enabled,
  });
}

function PaymentCell({ payment, onOpen }: { payment: RestPayment; onOpen: (id: string) => void }) {
  return (
    <div className="flex flex-col items-start gap-0.5">
      <DocumentLink onClick={() => onOpen(payment.id)}>{payment.paymentNumber}</DocumentLink>
      <span className="num text-xs text-muted-foreground">{formatDate(payment.date)}</span>
      <span className="max-w-40 truncate text-sm font-medium sm:hidden">{payment.party.name}</span>
    </div>
  );
}

export function PaymentRestsTab() {
  const { t } = useTranslation('paymentRest');
  const queryClient = useQueryClient();
  const list = useListState({ filters: REST_FILTERS });
  const [deciding, setDeciding] = useState<OpenRest | null>(null);
  const [cancelling, setCancelling] = useState<DecidedRest | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const canDecide = can('payment', 'edit');
  const canCancel = canDecide && cap('doc.cancel');
  const decided = list.filters.view === 'decided';

  const params = { page: list.page, limit: list.pageSize, ...(list.search && { search: list.search }), ...(list.filters.side && { side: list.filters.side }) };
  const openQuery = useRests<OpenRest>('open', params, !decided);
  const decidedQuery = useRests<DecidedRest>('decided', params, decided);
  const query = decided ? decidedQuery : openQuery;

  const { key: idempotencyKey } = useIdempotencyKey(cancelling?.id);
  const cancelMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.post(`/payments/rest-decisions/${id}/cancel`, { reason }, { idempotencyKey }),
    onSuccess: () => {
      toast.success(t('toast.cancelled'));
      refreshPayments(queryClient);
      setCancelling(null);
    },
    onError: (err: ApiError) => toast.error(err.response?.data?.error || t('toast.cancelFailed')),
  });

  const openColumns = useMemo<ColumnDef<OpenRest>[]>(() => [
    { id: 'payment', header: t('columns.payment'), cell: ({ row }) => <PaymentCell payment={row.original.payment} onOpen={setDetailId} /> },
    { id: 'party', header: t('columns.party'), meta: { hideBelow: 'sm', cellClassName: 'max-w-72' }, cell: ({ row }) => <span className="block truncate font-medium">{row.original.payment.party.name}</span> },
    {
      id: 'period', header: t('columns.period'), meta: { hideBelow: 'md' },
      cell: ({ row: { original: { payment } } }) => (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          {payment.fiscalYear}
          <Badge variant={payment.period === 'open' ? 'success' : 'neutral'}>{t(`period.${payment.period}`)}</Badge>
        </span>
      ),
    },
    {
      id: 'rest', header: t('columns.rest'), meta: { align: 'right' },
      cell: ({ row: { original: { rest, available } } }) => (
        <div className="flex flex-col items-end">
          <span className="num font-medium">{formatRupiah(Number(rest))}</span>
          {available !== rest && <span className="text-xs text-muted-foreground">{t('usable', { amount: formatRupiah(Number(available)) })}</span>}
        </div>
      ),
    },
    ...(canDecide ? [{
      id: 'actions', header: () => <span className="sr-only">{t('columns.actions')}</span>, meta: { align: 'right' as const },
      cell: ({ row }: { row: { original: OpenRest } }) => (
        <Button size="sm" variant="outline" className="h-11 sm:h-8" aria-label={`${t('decide')} ${row.original.payment.paymentNumber}`} onClick={() => setDeciding(row.original)}>
          {t('decide')}
        </Button>
      ),
    }] : []),
  ], [t, canDecide]);

  const decidedColumns = useMemo<ColumnDef<DecidedRest>[]>(() => [
    { id: 'payment', header: t('columns.payment'), cell: ({ row }) => <PaymentCell payment={row.original.payment} onOpen={setDetailId} /> },
    { id: 'party', header: t('columns.party'), meta: { hideBelow: 'sm', cellClassName: 'max-w-72' }, cell: ({ row }) => <span className="block truncate font-medium">{row.original.payment.party.name}</span> },
    {
      id: 'decision', header: t('columns.decision'), meta: { cellClassName: 'max-w-80' },
      cell: ({ row: { original: d } }) => (
        <div className="min-w-0">
          <span className="font-medium">{t(`decisions.${d.decision}`)}</span>
          <span className="block truncate text-xs text-muted-foreground" title={d.reason ?? undefined}>
            {d.fromRepair ? t('fromRepair') : [d.target?.invoiceNumber, d.resultPayment?.paymentNumber, d.reason].filter(Boolean).join(' · ')}
          </span>
        </div>
      ),
    },
    { id: 'amount', header: t('columns.amount'), meta: { align: 'right' }, cell: ({ row }) => <span className="num font-medium">{formatRupiah(Number(row.original.amount))}</span> },
    {
      id: 'by', header: t('columns.by'), meta: { hideBelow: 'lg' },
      cell: ({ row: { original: d } }) => <span className="text-muted-foreground">{[d.decidedBy, formatDate(d.decidedAt)].filter(Boolean).join(', ')}</span>,
    },
    {
      id: 'actions', header: () => <span className="sr-only">{t('columns.actions')}</span>, meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
      cell: ({ row: { original: d } }) => (
        <RowActions
          label={t('rowActions', { number: d.payment.paymentNumber })}
          actions={[
            { label: t('viewPayment'), icon: Eye, onSelect: () => setDetailId(d.payment.id) },
            { label: t('cancelDecision'), icon: XCircle, tone: 'danger', hidden: !canCancel || d.fromRepair, onSelect: () => setCancelling(d) },
          ]}
        />
      ),
    },
  ], [t, canCancel]);

  const table = {
    ...listTableProps(list, query.data?.total), label: t('list.label'), itemLabel: t('list.itemLabel'),
    loading: query.isLoading, fetching: query.isFetching && query.isPlaceholderData, error: query.error, onRetry: () => void query.refetch(),
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t('list.intro', { amount: formatRupiah(Number(query.data?.totalAmount ?? 0)) })}</p>
      <FilterBar
        list={list} searchPlaceholder={t('list.search')}
        status={{ key: 'view', label: t('list.view'), allLabel: t('list.open'), options: [{ value: 'decided', label: t('list.decided') }] }}
      >
        <SelectFilter
          label={t('list.side')} allLabel={t('list.allSides')} value={list.filters.side} onChange={(side) => list.setFilter('side', side)}
          options={[{ value: 'sales', label: t('list.sales') }, { value: 'purchase', label: t('list.purchase') }]}
        />
      </FilterBar>
      {decided ? (
        <DataTable {...table} columns={decidedColumns} data={decidedQuery.data?.data} getRowId={(r) => r.id}
          empty={{ title: t('list.emptyDecided'), description: t('list.emptyDecidedHint') }} />
      ) : (
        <DataTable {...table} columns={openColumns} data={openQuery.data?.data} getRowId={(r) => r.payment.id}
          empty={{ title: t('list.emptyOpen'), description: t('list.emptyOpenHint') }} />
      )}

      <RestDecisionDialog row={deciding} onClose={() => setDeciding(null)} />
      <ConfirmDialog
        open={cancelling !== null} onOpenChange={(open) => !open && setCancelling(null)} tone="danger" requireReason
        title={t('cancelDialog.title')} description={t('cancelDialog.description', { number: cancelling?.payment.paymentNumber ?? '' })}
        confirmLabel={t('cancelDialog.confirm')} loading={cancelMutation.isPending}
        onConfirm={(reason) => (cancelling ? cancelMutation.mutateAsync({ id: cancelling.id, reason: reason ?? '' }) : undefined)}
      />
      {detailId && <PaymentDetailDrawer paymentId={detailId} onClose={() => setDetailId(null)} />}
    </div>
  );
}
