/**
 * Goods receipts (/goods-receipts, STT/BPB). Billing state is goods_receipts.billing_status
 * (Unbilled / Partial / Billed, E5-R12); customer-owned goods ("Titipan") are never invoiced.
 * The server filter uses the same values; a partly billed STT is both "not billed" and "billed".
 */
import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ColumnDef } from '@tanstack/react-table';
import { Eye, Plus } from 'lucide-react';
import api from '@/lib/api';
import { formatDate, formatNumber } from '@/lib/format';
import { statusOptions } from '@/lib/status';
import { can } from '@/lib/permissions';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import {
  DataTable,
  DocumentLink,
  FilterBar,
  PageHeader,
  PartyFilter,
  RowActions,
  StatusBadge,
  listTableProps,
  type Paginated,
} from '@/components/shared';
import GoodsReceiptModal from '@/components/GoodsReceiptModal';
import GoodsReceiptDetailDrawer from '@/components/GoodsReceiptDetailDrawer';
import { goodsReceiptDisplayStatus } from '@/components/purchase/receipt-billing';

interface GoodsReceiptRow {
  id: string;
  sttNumber: string;
  date: string;
  status: string;
  isCustomerOwned: boolean;
  billingStatus?: string | null;
  nomorMobil: string | null;
  supplier?: { id: string; name: string } | null;
  invoice?: { id: string; invoiceNumber: string } | null;
  purchaseOrder?: { id: string; poNumber: string } | null;
  _count?: { items: number };
}

const ENDPOINT = '/goods-receipts';
const FILTER_KEYS = ['status', 'partyId', 'startDate', 'endDate'] as const;
// Filter values are what the API expects; labels match the row badges.
const STATUS_FILTER_VALUES = ['Uninvoiced', 'Invoiced', 'CustomerOwned', 'Cancelled'];

export const GoodsReceipts = () => {
  const { t } = useTranslation('purchasing');
  // Built per render (not at module load) so the labels follow the UI language.
  const statusFilter = statusOptions(STATUS_FILTER_VALUES, 'goods_receipt');
  const list = useListState({ filters: FILTER_KEYS, defaultSort: { id: 'date', desc: true } });
  const [density, setDensity] = useTableDensity();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const canCreate = can('goods_receipt', 'edit');

  const receiptsQuery = useQuery({
    queryKey: ['goods-receipts', 'list', list.params],
    queryFn: async () => (await api.get<Paginated<GoodsReceiptRow>>(ENDPOINT, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });

  const columns = useMemo<ColumnDef<GoodsReceiptRow>[]>(
    () => [
      {
        id: 'sttNumber',
        header: t('receiptList.columns.number'),
        enableSorting: true,
        sortDescFirst: true,
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-0.5">
            <DocumentLink onClick={() => setSelectedId(row.original.id)}>{row.original.sttNumber}</DocumentLink>
            {/* Mobile: supplier + date stacked here because their columns are hidden. */}
            <span className="max-w-[8.25rem] truncate text-sm font-medium text-foreground sm:hidden">
              {row.original.supplier?.name ?? '—'}
            </span>
            <span className="num text-xs text-muted-foreground md:hidden">{formatDate(row.original.date)}</span>
          </div>
        ),
      },
      {
        id: 'date',
        header: t('receiptList.columns.date'),
        enableSorting: true,
        sortDescFirst: true,
        meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
        cell: ({ row }) => formatDate(row.original.date),
      },
      {
        id: 'supplier',
        header: t('receiptList.columns.supplier'),
        enableSorting: true,
        meta: { hideBelow: 'sm', cellClassName: 'min-w-40 max-w-72' },
        cell: ({ row }) => <p className="truncate font-medium text-foreground">{row.original.supplier?.name ?? '—'}</p>,
      },
      {
        id: 'purchaseOrder',
        header: () => <abbr title={t('receiptList.columns.poTitle')}>{t('receiptList.columns.po')}</abbr>,
        meta: { hideBelow: 'lg', cellClassName: 'whitespace-nowrap' },
        cell: ({ row }) =>
          row.original.purchaseOrder ? (
            <span className="num font-mono text-xs text-foreground">{row.original.purchaseOrder.poNumber}</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        id: 'nomorMobil',
        header: t('receiptList.columns.vehicleNo'),
        meta: { hideBelow: 'lg', cellClassName: 'whitespace-nowrap font-mono text-xs uppercase text-muted-foreground' },
        cell: ({ row }) => row.original.nomorMobil || '—',
      },
      {
        id: 'items',
        header: t('receiptList.columns.items'),
        meta: { align: 'right', hideBelow: 'xl', cellClassName: 'text-muted-foreground' },
        cell: ({ row }) => formatNumber(row.original._count?.items ?? 0),
      },
      {
        id: 'status',
        header: t('receiptList.columns.status'),
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-0.5">
            <StatusBadge status={goodsReceiptDisplayStatus(row.original)} docType="goods_receipt" />
            {/* Mobile: invoice number stacked here because its column is hidden. */}
            {row.original.invoice && (
              <span className="num font-mono text-xs text-muted-foreground md:hidden">
                {row.original.invoice.invoiceNumber}
              </span>
            )}
          </div>
        ),
      },
      {
        id: 'invoice',
        header: t('receiptList.columns.invoice'),
        meta: { hideBelow: 'md', cellClassName: 'whitespace-nowrap' },
        cell: ({ row }) =>
          row.original.invoice ? (
            <span className="num font-mono text-xs text-foreground">{row.original.invoice.invoiceNumber}</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('receiptList.columns.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => (
          <RowActions
            label={t('receiptList.rowActions', { number: row.original.sttNumber })}
            actions={[{ label: t('receiptList.viewDetail'), icon: Eye, onSelect: () => setSelectedId(row.original.id) }]}
          />
        ),
      },
    ],
    [t],
  );

  return (
    <div className="space-y-5 pb-8">
      <PageHeader
        title={t('receiptList.title')}
        description={t('receiptList.description')}
        actions={
          canCreate ? (
            <Button onClick={() => setIsModalOpen(true)}>
              <Plus aria-hidden />
              {t('receiptList.create')}
            </Button>
          ) : undefined
        }
      />

      <div className="space-y-3">
        <FilterBar
          list={list}
          searchLabel={t('receiptList.searchLabel')}
          searchPlaceholder={t('receiptList.searchPlaceholder')}
          status={{ options: statusFilter }}
          dateRange
        >
          <PartyFilter partyType="Supplier" value={list.filters.partyId} onChange={(v) => list.setFilter('partyId', v)} />
        </FilterBar>

        <DataTable
          {...listTableProps(list, receiptsQuery.data?.total)}
          label={t('receiptList.tableLabel')}
          itemLabel={t('receiptList.itemLabel')}
          columns={columns}
          data={receiptsQuery.data?.data}
          getRowId={(row) => row.id}
          loading={receiptsQuery.isLoading}
          fetching={receiptsQuery.isFetching && receiptsQuery.isPlaceholderData}
          error={receiptsQuery.error}
          onRetry={() => receiptsQuery.refetch()}
          onRowClick={(row) => setSelectedId(row.id)}
          density={density}
          onDensityChange={setDensity}
          empty={{
            title: t('receiptList.empty.title'),
            description: t('receiptList.empty.description'),
            action: canCreate ? (
              <Button size="sm" onClick={() => setIsModalOpen(true)}>
                <Plus aria-hidden />
                {t('receiptList.empty.action')}
              </Button>
            ) : undefined,
          }}
        />
      </div>

      {isModalOpen && <GoodsReceiptModal onClose={() => setIsModalOpen(false)} />}
      <GoodsReceiptDetailDrawer sttId={selectedId} onClose={() => setSelectedId(null)} />
    </div>
  );
};

export default GoodsReceipts;
