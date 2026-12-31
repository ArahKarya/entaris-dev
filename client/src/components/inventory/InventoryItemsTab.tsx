/**
 * Stok & Produksi → tab "Master Item" (?tab=items). List-kit page: KPIs from
 * /inventory/items/summary (same filters), server-side paging/sort/filter of
 * /inventory/items in list mode, stock per warehouse via `warehouseId`.
 */
import { useCallback, useMemo, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { AlertTriangle, Boxes, Download, History, NotebookTabs, PackageX, Pencil, Plus, Power, PowerOff, ReceiptText, Trash2, Wallet } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { downloadExcel } from '@/lib/exportExcel';
import { formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { refreshItemLists } from '@/lib/inventoryItemLists';
import { can } from '@/lib/permissions';
import { statusOptions } from '@/lib/status';
import { cn } from '@/lib/utils';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import {
  ConfirmDialog,
  DataTable,
  FilterBar,
  RowActions,
  StatCard,
  StatusBadge,
  listTableProps,
  type Paginated,
} from '@/components/shared';
import { SelectFilter, WarehouseFilter } from './filters';
import { withUnit } from './list-helpers';
import { ItemStockCardSheet } from './ItemStockCardSheet';
import { ItemVatStatusDialog } from './ItemVatStatusDialog';
import { NO_VAT_STATUS, VAT_STATUSES } from './vat-status';
import {
  ITEM_FILTER_KEYS,
  errorMessage,
  formatQty,
  itemStockStatus,
  type InventoryItemRow,
  type InventoryItemSummary,
} from './inventory-rows';

const ENDPOINT = '/inventory/items';
const STOCK_STATUSES = ['low', 'out', 'ok'];

interface InventoryItemsTabProps {
  canEdit: boolean;
  onCreate: () => void;
  onEdit: (item: InventoryItemRow) => void;
  onDelete: (item: InventoryItemRow) => void;
  onShowMovements: (item: InventoryItemRow) => void;
}

const stockValue = (i: InventoryItemRow) => (toNumber(i.currentStock) ?? 0) * (toNumber(i.averageCost) ?? 0);

export function InventoryItemsTab({ canEdit, onCreate, onEdit, onDelete, onShowMovements }: InventoryItemsTabProps) {
  const { t } = useTranslation(['inventory', 'vat']);
  const list = useListState({ filters: ITEM_FILTER_KEYS, defaultSort: { id: 'currentStock', desc: true } });
  // The stock card is movement history with values: inventory view, like the movement list.
  const canViewCard = can('inventory');
  const [stockCardItem, setStockCardItem] = useState<InventoryItemRow | null>(null);
  const [deactivating, setDeactivating] = useState<InventoryItemRow | null>(null);
  const queryClient = useQueryClient();
  /** Only the flag is sent; the server refuses to switch off an item that still has stock. */
  const setActive = useCallback(async (item: InventoryItemRow, isActive: boolean) => {
    try {
      await api.put(`${ENDPOINT}/${item.id}`, { isActive });
      toast.success(t(isActive ? 'inventoryItemsTab.toast.activated' : 'inventoryItemsTab.toast.deactivated', { name: item.name }));
    } catch (err) {
      toast.error(errorMessage(err, t('inventoryItemsTab.toast.activeFailed')));
    } finally {
      void refreshItemLists(queryClient);
    }
  }, [queryClient, t]);
  // Built per render so labels follow the UI language.
  const stockFilter = statusOptions(STOCK_STATUSES, 'inventory_item');
  const activeFilter = [
    { value: 'true', label: t('inventoryItemsTab.active') },
    { value: 'false', label: t('inventoryItemsTab.inactive') },
  ];
  const vatFilter = [
    { value: NO_VAT_STATUS, label: t('vat:item.filterEmpty') },
    ...VAT_STATUSES.map((status) => ({ value: status as string, label: t(`vat:item.${status}`) })),
  ];
  const [settingVat, setSettingVat] = useState(false);
  const [density, setDensity] = useTableDensity();
  const [exporting, setExporting] = useState(false);
  const perWarehouse = !!list.filters.warehouseId;

  const itemsQuery = useQuery({
    queryKey: ['inventory-items', 'list', list.params],
    queryFn: async () => (await api.get<Paginated<InventoryItemRow>>(ENDPOINT, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });
  const summaryQuery = useQuery({
    queryKey: ['inventory-items', 'summary', list.filterParams],
    queryFn: async () => (await api.get<InventoryItemSummary>(`${ENDPOINT}/summary`, { params: list.filterParams })).data,
    placeholderData: keepPreviousData,
  });

  const total = itemsQuery.data?.total;
  const pageItems = itemsQuery.data?.data ?? [];
  // Items of the previous filter stay on screen while the next page loads; they must not be set.
  const canSetVat = canEdit && list.filters.vatStatus === NO_VAT_STATUS && pageItems.length > 0 && !itemsQuery.isPlaceholderData;
  const summary = summaryQuery.data;
  const kpiLoading = !summary && !summaryQuery.isError;
  const categoryOptions = useMemo(
    () => (summary?.categories ?? []).map((c) => ({ value: c, label: c })),
    [summary?.categories],
  );

  const handleExport = async () => {
    setExporting(true);
    try {
      const params = { ...list.filterParams, sort: list.params.sort ?? '-currentStock' };
      await downloadExcel(`${ENDPOINT}/export`, params, 'master-item');
    } catch {
      toast.error(t('inventoryItemsTab.exportFailed'));
    } finally {
      setExporting(false);
    }
  };

  const columns = useMemo<ColumnDef<InventoryItemRow>[]>(
    () => [
      {
        id: 'code',
        header: t('inventoryItemsTab.columns.code'),
        enableSorting: true,
        meta: { hideBelow: 'md', cellClassName: 'whitespace-nowrap' },
        cell: ({ row }) => <span className="num font-mono text-xs text-foreground">{row.original.code}</span>,
      },
      {
        id: 'name',
        header: t('inventoryItemsTab.columns.name'),
        enableSorting: true,
        meta: { cellClassName: 'min-w-36 max-w-80' },
        cell: ({ row }) => {
          const i = row.original;
          return (
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="line-clamp-2 font-medium break-words text-foreground">{i.name}</span>
                {!i.isActive && <StatusBadge status="inactive" dot={false} />}
              </p>
              <p className="num font-mono text-xs text-muted-foreground md:hidden">{i.code}</p>
              {i.description && (
                <p className="truncate text-xs text-muted-foreground group-data-[density=compact]/table:hidden max-md:hidden">
                  {i.description}
                </p>
              )}
            </div>
          );
        },
      },
      {
        id: 'category',
        header: t('inventoryItemsTab.columns.category'),
        enableSorting: true,
        meta: { hideBelow: 'lg', cellClassName: 'text-muted-foreground' },
        cell: ({ row }) => row.original.category || '—',
      },
      {
        id: 'currentStock',
        header: perWarehouse ? t('inventoryItemsTab.columns.warehouseStock') : t('inventoryItemsTab.columns.stock'),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right' },
        cell: ({ row }) => {
          const i = row.original;
          const status = itemStockStatus(i);
          const warn = status !== 'ok';
          return (
            <div className="flex flex-col items-end gap-1">
              <span className={cn('inline-flex items-center gap-1', warn ? 'font-semibold text-danger-text' : 'text-foreground')}>
                {warn && <AlertTriangle className="size-3.5 shrink-0" aria-hidden />}
                {formatQty(i.currentStock)}
                <span className="text-xs font-normal text-muted-foreground">{i.unit}</span>
              </span>
              {/* Mobile: stock state stacked here because its column is hidden. */}
              {warn && <StatusBadge status={status} docType="inventory_item" className="sm:hidden" />}
            </div>
          );
        },
      },
      {
        id: 'minimumStock',
        header: t('inventoryItemsTab.columns.minimumStock'),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right', hideBelow: 'md', cellClassName: 'text-muted-foreground' },
        cell: ({ row }) => (toNumber(row.original.minimumStock) ? formatQty(row.original.minimumStock) : '—'),
      },
      {
        id: 'stockValue',
        header: () => withUnit(t('inventoryItemsTab.columns.stockValue')),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right', hideBelow: 'xl' },
        cell: ({ row }) => formatRupiah(stockValue(row.original), { symbol: false }),
      },
      {
        id: 'stockStatus',
        header: t('inventoryItemsTab.columns.stockStatus'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => <StatusBadge status={itemStockStatus(row.original)} docType="inventory_item" />,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('inventoryItemsTab.columns.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => {
          const i = row.original;
          return (
            <RowActions
              label={t('inventoryItemsTab.rowActions', { code: i.code })}
              actions={[
                { label: t('inventoryItemsTab.actions.history'), icon: History, onSelect: () => onShowMovements(i) },
                { label: t('inventoryItemsTab.actions.stockCard'), icon: NotebookTabs, hidden: !canViewCard, onSelect: () => setStockCardItem(i) },
                { label: t('inventoryItemsTab.actions.edit'), icon: Pencil, hidden: !canEdit, onSelect: () => onEdit(i) },
                { label: t('inventoryItemsTab.actions.deactivate'), icon: PowerOff, hidden: !canEdit || !i.isActive, onSelect: () => setDeactivating(i) },
                { label: t('inventoryItemsTab.actions.activate'), icon: Power, hidden: !canEdit || i.isActive, onSelect: () => void setActive(i, true) },
                { label: t('inventoryItemsTab.actions.delete'), icon: Trash2, tone: 'danger', hidden: !canEdit, onSelect: () => onDelete(i) },
              ]}
            />
          );
        },
      },
    ],
    [t, perWarehouse, canEdit, canViewCard, onEdit, onDelete, onShowMovements, setActive],
  );

  return (
    <div className="space-y-5">
      <section aria-label={t('inventoryItemsTab.kpi.sectionLabel')} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label={t('inventoryItemsTab.kpi.count')}
          icon={Boxes}
          loading={kpiLoading}
          value={summary ? formatNumber(summary.count) : '—'}
          hint={summary ? t('inventoryItemsTab.kpi.activeHint', { n: formatNumber(summary.activeCount) }) : undefined}
        />
        <StatCard
          label={t('inventoryItemsTab.kpi.value')}
          icon={Wallet}
          loading={kpiLoading}
          value={summary ? formatRupiah(summary.stockValue, { compact: true }) : '—'}
          valueTitle={summary ? formatRupiah(summary.stockValue) : undefined}
          hint={perWarehouse ? t('inventoryItemsTab.kpi.valueHintWarehouse') : t('inventoryItemsTab.kpi.valueHint')}
        />
        <StatCard
          label={t('inventoryItemsTab.kpi.low')}
          icon={AlertTriangle}
          loading={kpiLoading}
          value={summary ? formatNumber(summary.lowCount) : '—'}
          hint={t('inventoryItemsTab.kpi.lowHint')}
        />
        <StatCard
          label={t('inventoryItemsTab.kpi.out')}
          icon={PackageX}
          loading={kpiLoading}
          value={summary ? formatNumber(summary.outCount) : '—'}
          hint={t('inventoryItemsTab.kpi.outHint')}
        />
      </section>

      <div className="space-y-3">
        <FilterBar
          list={list}
          searchLabel={t('inventoryItemsTab.searchLabel')}
          searchPlaceholder={t('inventoryItemsTab.searchPlaceholder')}
          status={{ options: stockFilter, key: 'stockStatus', label: t('inventoryItemsTab.stockStatusFilter'), allLabel: t('inventoryItemsTab.allStock') }}
          actions={
            <>
              {canSetVat && (
                <Button variant="outline" onClick={() => setSettingVat(true)}>
                  <ReceiptText aria-hidden />
                  {t('vat:item.setMany')}
                </Button>
              )}
              <Button variant="outline" onClick={handleExport} loading={exporting} disabled={!total}>
                <Download aria-hidden />
                <span className="sr-only sm:not-sr-only">{t('inventoryItemsTab.exportExcel')}</span>
              </Button>
            </>
          }
        >
          <SelectFilter
            label={t('inventoryItemsTab.itemStatusFilter')}
            allLabel={t('inventoryItemsTab.activeAndInactive')}
            options={activeFilter}
            value={list.filters.isActive}
            onChange={(v) => list.setFilter('isActive', v)}
          />
          {categoryOptions.length > 0 && (
            <SelectFilter
              label={t('inventoryItemsTab.categoryFilter')}
              allLabel={t('inventoryItemsTab.allCategories')}
              options={categoryOptions}
              value={list.filters.category}
              onChange={(v) => list.setFilter('category', v)}
            />
          )}
          <SelectFilter
            label={t('vat:item.label')}
            allLabel={t('vat:item.filterAll')}
            options={vatFilter}
            value={list.filters.vatStatus}
            onChange={(v) => list.setFilter('vatStatus', v)}
          />
          <WarehouseFilter
            value={list.filters.warehouseId}
            onChange={(v) => list.setFilter('warehouseId', v)}
            allLabel={t('inventoryItemsTab.allWarehousesTotal')}
            className="w-[calc(50%-0.25rem)] sm:w-56"
          />
        </FilterBar>

        <DataTable
          {...listTableProps(list, total)}
          label={t('inventoryItemsTab.tableLabel')}
          itemLabel={t('inventoryItemsTab.itemLabel')}
          columns={columns}
          data={itemsQuery.data?.data}
          getRowId={(row) => row.id}
          loading={itemsQuery.isLoading}
          fetching={itemsQuery.isFetching && itemsQuery.isPlaceholderData}
          error={itemsQuery.error}
          onRetry={() => itemsQuery.refetch()}
          density={density}
          onDensityChange={setDensity}
          empty={{
            title: t('inventoryItemsTab.empty.title'),
            description: t('inventoryItemsTab.empty.description'),
            action: canEdit ? (
              <Button size="sm" onClick={onCreate}>
                <Plus aria-hidden />
                {t('inventoryItemsTab.empty.action')}
              </Button>
            ) : undefined,
          }}
        />
      </div>
      <ConfirmDialog
        open={deactivating !== null}
        onOpenChange={(open) => !open && setDeactivating(null)}
        title={t('inventoryItemsTab.deactivate.title', { name: deactivating?.name ?? '' })}
        description={t('inventoryItemsTab.deactivate.description')}
        confirmLabel={t('inventoryItemsTab.deactivate.confirm')}
        onConfirm={() => (deactivating ? setActive(deactivating, false) : undefined)}
      />
      {settingVat && <ItemVatStatusDialog items={pageItems} onClose={() => setSettingVat(false)} />}
      <ItemStockCardSheet item={stockCardItem} onClose={() => setStockCardItem(null)} />
    </div>
  );
}
