/**
 * Stock opname (/stock-opname); detail and count form are URL-addressable (?opname=<id> | ?opname=new),
 * and so are the drafts (?tab=drafts, ?tab=drafts&draft=<id>).
 * No KPI cards: the endpoint has no /summary and page-subset KPIs mislead.
 */
import { useCallback, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { ChevronLeft, Eye, Plus, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatNumber, formatRupiah } from '@/lib/format';
import { statusOptions } from '@/lib/status';
import { can, cap } from '@/lib/permissions';
import { LIST_PARAM, useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  ComboboxFilter,
  ConfirmDialog,
  DataTable,
  DocumentLink,
  FilterBar,
  PageHeader,
  RowActions,
  StatusBadge,
  listTableProps,
  type Paginated,
} from '@/components/shared';
import { StockOpnameDetailView } from '@/components/stock-opname/StockOpnameDetailView';
import { StockOpnameCountForm } from '@/components/stock-opname/StockOpnameCountForm';
import { OpnameByWarehouse } from '@/components/stock-opname/OpnameByWarehouse';
import { OpnameDraftForm } from '@/components/stock-opname/OpnameDraftForm';
import { OpnameDraftList } from '@/components/stock-opname/OpnameDraftList';

type Num = string | number;

interface WarehouseRef {
  id: string;
  code: string;
  name: string;
}

interface StockOpnameRow {
  id: string;
  opnameNumber: string;
  date: string;
  status: string;
  notes: string | null;
  createdBy?: { fullName: string } | null;
  _count?: { items: number };
  /** Gross Σ |value| of the lines (legacy). */
  totalVariance: Num;
  /** Surplus − deficit + revaluation (E3-R14); absent from servers before it. */
  netValue?: Num;
  itemsWithDiff: number;
  /** Warehouses touched by the adjustment movements (sent with `page`). */
  warehouses?: WarehouseRef[];
  /** The Customer whose consigned goods were counted. */
  ownerParty?: { id: string; name: string } | null;
}

const ENDPOINT = '/stock-opname';
const DETAIL_PARAM = 'opname';
const NEW_VALUE = 'new';
const DRAFT_PARAM = 'draft';
const TAB_PARAM = 'tab';
const DRAFTS_TAB = 'drafts';
const WAREHOUSE_PARAM = 'warehouse';
const FILTER_KEYS = ['status', 'warehouseId', 'startDate', 'endDate'] as const;
/** Params of the active tab's list, cleared on a tab switch. */
const LIST_KEYS = [...Object.values(LIST_PARAM), ...FILTER_KEYS];
const STATUS_FILTER = statusOptions(['Submitted', 'Cancelled'], 'stock_opname');

const withUnit = (label: string) => (
  <>
    {label} <span className="normal-case">(Rp)</span>
  </>
);

const warehouseLabel = (row: StockOpnameRow) =>
  row.warehouses && row.warehouses.length > 0 ? row.warehouses.map((w) => w.name).join(', ') : '—';

export function StockOpnamePage() {
  const { t } = useTranslation('inventory');
  const { t: tk } = useTranslation('consignment');
  const cancelMessage = t('stockOpnamePage.cancelDialog.message');
  const queryClient = useQueryClient();
  const list = useListState({ filters: FILTER_KEYS, defaultSort: { id: 'date', desc: true } });
  const [density, setDensity] = useTableDensity();
  const [searchParams, setSearchParams] = useSearchParams();
  const [cancelTarget, setCancelTarget] = useState<{ id: string; opnameNumber: string } | null>(null);
  const canEdit = can('stock_opname', 'edit');
  // A role that only fills in drafts sees neither the posted counts nor a way to post.
  const canViewCounts = can('stock_opname', 'view');
  const canDraft = canEdit || can('stock_opname_draft', 'edit');
  const waits = !cap('approval.bypass');
  const canCancel = canEdit && cap('doc.cancel');

  const detailParam = searchParams.get(DETAIL_PARAM);
  const creating = detailParam === NEW_VALUE && canDraft;
  const selectedId = canViewCounts && detailParam && detailParam !== NEW_VALUE ? detailParam : null;

  const draftId = searchParams.get(DRAFT_PARAM);
  const tab = !canViewCounts || searchParams.get(TAB_PARAM) === DRAFTS_TAB ? DRAFTS_TAB : 'counts';
  const listing = !creating && !selectedId && !draftId;

  const setParam = (key: string, value: string | null) =>
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value) next.set(key, value);
      else next.delete(key);
      next.delete(WAREHOUSE_PARAM);
      return next;
    });
  const setDetail = (value: string | null) => setParam(DETAIL_PARAM, value);
  /** "Mulai opname" of a warehouse; its card is on the list only. */
  const startCount = (warehouse: string) => setSearchParams({ [DETAIL_PARAM]: NEW_VALUE, [WAREHOUSE_PARAM]: warehouse });
  const changeTab = (next: string) =>
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      for (const key of [...LIST_KEYS, TAB_PARAM]) params.delete(key);
      if (next === DRAFTS_TAB) params.set(TAB_PARAM, DRAFTS_TAB);
      return params;
    });
  // Stable, because the columns of the draft list depend on it.
  const openDraft = useCallback((id: string) => setSearchParams({ [TAB_PARAM]: DRAFTS_TAB, [DRAFT_PARAM]: id }), [setSearchParams]);

  const listHref = useMemo(() => {
    const next = new URLSearchParams(searchParams);
    next.delete(DETAIL_PARAM);
    next.delete(DRAFT_PARAM);
    next.delete(WAREHOUSE_PARAM);
    const qs = next.toString();
    return qs ? `/stock-opname?${qs}` : '/stock-opname';
  }, [searchParams]);

  const breadcrumb = (
    <Link
      to={listHref}
      className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ChevronLeft className="size-3.5" aria-hidden />
      {t('stockOpnamePage.title')}
    </Link>
  );

  const listQuery = useQuery({
    queryKey: ['stock-opname', 'list', list.params],
    queryFn: async () => (await api.get<Paginated<StockOpnameRow>>(ENDPOINT, { params: list.params })).data,
    placeholderData: keepPreviousData,
    enabled: listing && tab !== DRAFTS_TAB,
  });

  const warehousesQuery = useQuery({
    queryKey: ['warehouses', 'filter-options'],
    queryFn: async () => (await api.get<{ data: WarehouseRef[] }>('/warehouses')).data.data,
    staleTime: 5 * 60_000,
    enabled: listing,
  });
  const warehouseOptions = useMemo(
    () => (warehousesQuery.data ?? []).map((w) => ({ value: w.id, label: w.name, hint: w.code })),
    [warehousesQuery.data],
  );

  const invalidateAfterChange = () => {
    queryClient.invalidateQueries({ queryKey: ['stock-opname'] });
    queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
  };

  const handleCancel = async () => {
    if (!cancelTarget) return;
    try {
      await api.put(`${ENDPOINT}/${cancelTarget.id}/cancel`);
      toast.success(t('stockOpnamePage.toast.cancelled'));
      invalidateAfterChange();
      queryClient.invalidateQueries({ queryKey: ['stock-opname-detail', cancelTarget.id] });
      if (selectedId === cancelTarget.id) setDetail(null);
    } catch (err: unknown) {
      const message = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(message || t('stockOpnamePage.toast.cancelFailed'));
    } finally {
      setCancelTarget(null);
    }
  };

  const columns = useMemo<ColumnDef<StockOpnameRow>[]>(
    () => [
      {
        id: 'opnameNumber',
        header: t('stockOpnamePage.columns.number'),
        enableSorting: true,
        sortDescFirst: true,
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-0.5">
            <DocumentLink onClick={() => setDetail(row.original.id)}>{row.original.opnameNumber}</DocumentLink>
            {row.original.ownerParty && <span className="max-w-56 truncate text-xs text-muted-foreground">{tk('count.of', { name: row.original.ownerParty.name })}</span>}
            {/* Mobile: date + warehouse stacked here because their columns are hidden. */}
            <span className="num text-xs text-muted-foreground md:hidden">{formatDate(row.original.date)}</span>
            <span className="max-w-44 truncate text-xs text-muted-foreground lg:hidden">{warehouseLabel(row.original)}</span>
          </div>
        ),
      },
      {
        id: 'date',
        header: t('stockOpnamePage.columns.date'),
        enableSorting: true,
        sortDescFirst: true,
        meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
        cell: ({ row }) => formatDate(row.original.date),
      },
      {
        id: 'warehouse',
        header: t('stockOpnamePage.columns.warehouse'),
        meta: { hideBelow: 'lg', cellClassName: 'max-w-56' },
        cell: ({ row }) => <span className="block truncate text-foreground">{warehouseLabel(row.original)}</span>,
      },
      {
        id: 'items',
        header: t('stockOpnamePage.columns.itemsCounted'),
        meta: { align: 'right', hideBelow: 'xl', cellClassName: 'text-muted-foreground' },
        cell: ({ row }) => formatNumber(row.original._count?.items ?? 0),
      },
      {
        id: 'itemsWithDiff',
        header: t('stockOpnamePage.columns.itemsWithDiff'),
        meta: { align: 'right', hideBelow: 'sm' },
        cell: ({ row }) => formatNumber(row.original.itemsWithDiff ?? 0),
      },
      {
        id: 'totalVariance',
        header: () => withUnit(t('stockOpnamePage.columns.netValue')),
        // The heading wraps on a phone, so the row menu stays on screen.
        meta: { align: 'right', headerClassName: 'whitespace-normal sm:whitespace-nowrap' },
        cell: ({ row }) => (
          <div className="flex flex-col items-end gap-1">
            <span className="font-medium text-foreground">
              {formatRupiah(row.original.netValue ?? 0, { symbol: false })}
            </span>
            {/* Mobile: status stacked here because its column is hidden. */}
            <StatusBadge status={row.original.status} docType="stock_opname" className="sm:hidden" />
          </div>
        ),
      },
      {
        id: 'status',
        header: t('stockOpnamePage.columns.status'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => <StatusBadge status={row.original.status} docType="stock_opname" />,
      },
      {
        id: 'createdBy',
        header: t('stockOpnamePage.columns.createdBy'),
        meta: { hideBelow: 'lg', cellClassName: 'text-muted-foreground' },
        cell: ({ row }) => row.original.createdBy?.fullName ?? '—',
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('stockOpnamePage.columns.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => {
          const so = row.original;
          return (
            <RowActions
              label={t('stockOpnamePage.rowActions.label', { number: so.opnameNumber })}
              actions={[
                { label: t('stockOpnamePage.rowActions.view'), icon: Eye, onSelect: () => setDetail(so.id) },
                {
                  label: t('stockOpnamePage.rowActions.cancel'),
                  icon: XCircle,
                  tone: 'danger',
                  hidden: !canCancel || so.status !== 'Submitted',
                  onSelect: () => setCancelTarget({ id: so.id, opnameNumber: so.opnameNumber }),
                },
              ]}
            />
          );
        },
      },
    ],
    // setDetail only wraps the stable setSearchParams.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canCancel, t, tk],
  );

  const cancelDialog = (
    <ConfirmDialog
      open={!!cancelTarget}
      onOpenChange={(open) => !open && setCancelTarget(null)}
      title={t('stockOpnamePage.cancelDialog.title')}
      description={
        cancelTarget ? (
          <>
            <span className="num font-medium text-foreground">{cancelTarget.opnameNumber}</span>: {cancelMessage}
          </>
        ) : (
          cancelMessage
        )
      }
      tone="danger"
      confirmLabel={t('stockOpnamePage.cancelDialog.confirm')}
      onConfirm={handleCancel}
    />
  );

  if (creating) {
    return (
      <StockOpnameCountForm
        breadcrumb={breadcrumb}
        canPost={canEdit}
        waits={waits}
        startWarehouseId={searchParams.get(WAREHOUSE_PARAM) ?? undefined}
        onBack={() => setDetail(null)}
        onSuccess={() => {
          setDetail(null);
          invalidateAfterChange();
        }}
        onDraft={(id) => {
          openDraft(id);
          invalidateAfterChange();
        }}
      />
    );
  }

  if (draftId) {
    return (
      <OpnameDraftForm
        key={draftId}
        id={draftId}
        breadcrumb={breadcrumb}
        canEdit={canDraft}
        canPost={canEdit}
        waits={waits}
        canViewCounts={canViewCounts}
        onBack={() => setParam(DRAFT_PARAM, null)}
        onChanged={invalidateAfterChange}
        onPosted={(opnameId) => {
          setSearchParams({ [DETAIL_PARAM]: opnameId }, { replace: true });
          invalidateAfterChange();
        }}
      />
    );
  }

  if (selectedId) {
    return (
      <>
        <StockOpnameDetailView id={selectedId} breadcrumb={breadcrumb} canCancel={canCancel} onCancel={setCancelTarget} />
        {cancelDialog}
      </>
    );
  }

  const openCreate = () => setDetail(NEW_VALUE);

  return (
    // Manual activation: see DeliveryOrders.tsx (one history entry per switch).
    <Tabs value={tab} onValueChange={changeTab} activationMode="manual" className="space-y-5 pb-8">
      <PageHeader
        title={t('stockOpnamePage.title')}
        description={t('stockOpnamePage.description')}
        actions={
          canDraft && (
            <Button onClick={openCreate}>
              <Plus aria-hidden />
              {t('stockOpnamePage.create')}
            </Button>
          )
        }
      >
        <TabsList variant="underline" aria-label={t('stockOpnamePage.tabs.label')}>
          {canViewCounts && <TabsTrigger value="counts">{t('stockOpnamePage.tabs.counts')}</TabsTrigger>}
          <TabsTrigger value={DRAFTS_TAB}>{t('stockOpnamePage.tabs.drafts')}</TabsTrigger>
        </TabsList>
      </PageHeader>

      <TabsContent value={DRAFTS_TAB} className="mt-0">
        <OpnameDraftList
          canEdit={canDraft}
          warehouses={{ options: warehouseOptions, loading: warehousesQuery.isLoading }}
          onOpen={openDraft}
          onChanged={() => void queryClient.invalidateQueries({ queryKey: ['stock-opname'] })}
        />
      </TabsContent>

      <TabsContent value="counts" className="mt-0 space-y-3">
        <OpnameByWarehouse canCount={canDraft} onStart={startCount} onOpenDraft={openDraft} onOpenCount={setDetail} />
        <FilterBar
          list={list}
          searchLabel={t('stockOpnamePage.filters.searchLabel')}
          searchPlaceholder={t('stockOpnamePage.filters.searchPlaceholder')}
          status={{ options: STATUS_FILTER }}
          dateRange
        >
          <ComboboxFilter
            label={t('stockOpnamePage.filters.warehouse')}
            allLabel={t('stockOpnamePage.filters.allWarehouses')}
            searchPlaceholder={t('stockOpnamePage.filters.searchWarehouse')}
            value={list.filters.warehouseId}
            onChange={(v) => list.setFilter('warehouseId', v)}
            options={warehouseOptions}
            loading={warehousesQuery.isLoading}
            className="w-full sm:w-52"
          />
        </FilterBar>

        <DataTable
          {...listTableProps(list, listQuery.data?.total)}
          label={t('stockOpnamePage.table.label')}
          itemLabel={t('stockOpnamePage.table.itemLabel')}
          columns={columns}
          data={listQuery.data?.data}
          getRowId={(row) => row.id}
          loading={listQuery.isLoading}
          fetching={listQuery.isFetching && listQuery.isPlaceholderData}
          error={listQuery.error}
          onRetry={() => listQuery.refetch()}
          onRowClick={(row) => setDetail(row.id)}
          density={density}
          onDensityChange={setDensity}
          empty={{
            title: t('stockOpnamePage.empty.title'),
            description: t('stockOpnamePage.empty.description'),
            action: canEdit ? (
              <Button size="sm" onClick={openCreate}>
                <Plus aria-hidden />
                {t('stockOpnamePage.empty.action')}
              </Button>
            ) : undefined,
          }}
        />
      </TabsContent>

      {cancelDialog}
    </Tabs>
  );
}
