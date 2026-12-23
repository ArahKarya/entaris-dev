/**
 * Server-paginated fixed asset register. KPI cards cover every active asset
 * and intentionally ignore the list filters.
 */
import { useMemo } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ColumnDef } from '@tanstack/react-table';
import { BadgeCheck, BookOpen, Building2, Eye, Pencil, Plus, Trash2, TrendingDown, Upload, Wallet } from 'lucide-react';
import api from '@/lib/api';
import { formatDate, formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { statusOptions } from '@/lib/status';
import type { ListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import {
  ComboboxFilter,
  DataTable,
  DocumentLink,
  FilterBar,
  RowActions,
  StatCard,
  StatusBadge,
  listTableProps,
  type Paginated,
} from '@/components/shared';
import { LEGACY_SOURCE, needsConfirmation, REGISTRATION_SOURCES, sourceLabel } from './acquisition';
import {
  ACTIVE_STATUS,
  FIXED_ASSET_ENDPOINT,
  type CategorySummaryRow,
  type FixedAssetFilterKey,
  type FixedAssetRow,
} from './types';

const STATUS_FILTER = statusOptions(['Active', 'Disposed', 'Cancelled'], 'fixed_asset');

interface FixedAssetRegisterProps {
  list: ListState<FixedAssetFilterKey>;
  canEdit: boolean;
  onOpen: (asset: FixedAssetRow) => void;
  onEdit: (asset: FixedAssetRow) => void;
  onDispose: (asset: FixedAssetRow) => void;
  /** Present only with edit permission and journal.control. */
  onConfirmLegacy?: (asset: FixedAssetRow) => void;
  onConfirmLegacyList?: () => void;
  onCreate: () => void;
}

const withUnit = (label: string) => (
  <>
    {label} <span className="normal-case">(Rp)</span>
  </>
);

const num = (v: unknown) => toNumber(v as string | number | null) ?? 0;
const money = (v: unknown) => formatRupiah(num(v), { symbol: false });

export function FixedAssetRegister({
  list, canEdit, onOpen, onEdit, onDispose, onConfirmLegacy, onConfirmLegacyList, onCreate,
}: FixedAssetRegisterProps) {
  const { t } = useTranslation('finance');
  const [density, setDensity] = useTableDensity();

  const assetsQuery = useQuery({
    queryKey: ['fixed-assets', 'list', list.params],
    queryFn: async () =>
      (await api.get<Paginated<FixedAssetRow>>(FIXED_ASSET_ENDPOINT, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });

  const summaryQuery = useQuery({
    queryKey: ['fixed-assets', 'summary-by-category'],
    queryFn: async () => (await api.get<CategorySummaryRow[]>(`${FIXED_ASSET_ENDPOINT}/summary/by-category`)).data,
  });

  /** How many old assets are still to be confirmed; only the count is read. */
  const legacyQuery = useQuery({
    queryKey: ['fixed-assets', 'legacy-count'],
    queryFn: async () =>
      (await api.get<Paginated<FixedAssetRow>>(FIXED_ASSET_ENDPOINT, { params: { page: 1, limit: 1, status: ACTIVE_STATUS, acquisitionSource: LEGACY_SOURCE } })).data.total,
  });
  const legacyCount = legacyQuery.data ?? 0;
  const sourceOptions = useMemo(() => [...REGISTRATION_SOURCES, LEGACY_SOURCE].map((s) => ({ value: s, label: sourceLabel(t, s) })), [t]);

  const categoriesQuery = useQuery({
    queryKey: ['fixed-assets', 'categories'],
    queryFn: async () => (await api.get<string[]>(`${FIXED_ASSET_ENDPOINT}/categories`)).data,
    staleTime: 5 * 60_000,
  });
  const categoryOptions = useMemo(
    () => (categoriesQuery.data ?? []).map((c) => ({ value: c, label: c })),
    [categoriesQuery.data],
  );

  const totals = useMemo(() => {
    const rows = summaryQuery.data;
    if (!rows) return null;
    return rows.reduce(
      (acc, r) => ({
        count: acc.count + num(r.count),
        cost: acc.cost + num(r.total_cost),
        accumulated: acc.accumulated + num(r.total_accumulated),
        bookValue: acc.bookValue + num(r.total_book_value),
      }),
      { count: 0, cost: 0, accumulated: 0, bookValue: 0 },
    );
  }, [summaryQuery.data]);
  const kpiLoading = !totals && !summaryQuery.isError;
  const kpiMoney = (v: number | undefined) => (v === undefined ? '—' : formatRupiah(v, { compact: true }));

  const columns = useMemo<ColumnDef<FixedAssetRow>[]>(
    () => [
      {
        id: 'assetNumber',
        header: t('fixedAssetRegister.columns.assetNumber'),
        enableSorting: true,
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-0.5">
            <DocumentLink onClick={() => onOpen(row.original)}>{row.original.assetNumber}</DocumentLink>
            {/* Mobile: name + category stacked here because their columns are hidden. */}
            <span className="line-clamp-2 max-w-44 text-sm font-medium break-words text-foreground sm:hidden">
              {row.original.name}
            </span>
            <span className="text-xs text-muted-foreground sm:hidden">{row.original.category}</span>
          </div>
        ),
      },
      {
        id: 'name',
        header: t('fixedAssetRegister.columns.name'),
        enableSorting: true,
        meta: { hideBelow: 'sm', cellClassName: 'min-w-44 max-w-80' },
        cell: ({ row }) => (
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground" title={row.original.name}>
              {row.original.name}
            </p>
            <p
              className="truncate text-xs text-muted-foreground group-data-[density=compact]/table:hidden"
              title={row.original.description ?? undefined}
            >
              {row.original.category}
              {row.original.description ? ` · ${row.original.description}` : ''}
            </p>
          </div>
        ),
      },
      {
        id: 'acquisitionDate',
        header: t('fixedAssetRegister.columns.acquisitionDate'),
        enableSorting: true,
        sortDescFirst: true,
        meta: { hideBelow: 'md', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
        cell: ({ row }) => formatDate(row.original.acquisitionDate),
      },
      {
        id: 'acquisitionCost',
        header: () => withUnit(t('fixedAssetRegister.columns.cost')),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right', hideBelow: 'md' },
        cell: ({ row }) => money(row.original.acquisitionCost),
      },
      {
        id: 'accumulatedDepreciation',
        header: () => withUnit(t('fixedAssetRegister.columns.accumulated')),
        enableSorting: true,
        sortDescFirst: true,
        // Wide screens only (≥1536px): derivable as cost − book value, and shown in the detail sheet.
        meta: {
          align: 'right',
          headerClassName: 'hidden 2xl:table-cell',
          cellClassName: 'hidden text-muted-foreground 2xl:table-cell',
        },
        cell: ({ row }) => money(row.original.accumulatedDepreciation),
      },
      {
        id: 'bookValue',
        header: () => withUnit(t('fixedAssetRegister.columns.bookValue')),
        enableSorting: true,
        sortDescFirst: true,
        meta: { align: 'right' },
        cell: ({ row }) => (
          <div className="flex flex-col items-end gap-1">
            <span className="font-semibold text-foreground">{money(row.original.bookValue)}</span>
            {/* Mobile: status stacked here because its column is hidden. */}
            <StatusBadge status={row.original.status} docType="fixed_asset" className="sm:hidden" />
          </div>
        ),
      },
      {
        id: 'status',
        header: t('fixedAssetRegister.columns.status'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) => <StatusBadge status={row.original.status} docType="fixed_asset" />,
      },
      {
        id: 'acquisitionSource',
        header: t('assetAcquisition.source'),
        meta: { hideBelow: 'lg' },
        cell: ({ row }) =>
          needsConfirmation(row.original) ? (
            <StatusBadge status={LEGACY_SOURCE} label={t('fixedAssetRegister.toConfirm')} tone="warning" />
          ) : (
            <span className="text-muted-foreground">{sourceLabel(t, row.original.acquisitionSource)}</span>
          ),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('fixedAssetRegister.columns.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => {
          const a = row.original;
          const writable = canEdit && a.status === ACTIVE_STATUS;
          return (
            <RowActions
              label={t('fixedAssetRegister.rowActions', { number: a.assetNumber })}
              actions={[
                { label: t('fixedAssetRegister.actions.view'), icon: Eye, onSelect: () => onOpen(a) },
                { label: t('fixedAssetRegister.actions.edit'), icon: Pencil, hidden: !writable, onSelect: () => onEdit(a) },
                {
                  label: t('fixedAssetDetailSheet.legacy.action'),
                  icon: BadgeCheck,
                  hidden: !onConfirmLegacy || !needsConfirmation(a),
                  onSelect: () => onConfirmLegacy?.(a),
                },
                {
                  label: t('fixedAssetRegister.actions.dispose'),
                  icon: Trash2,
                  tone: 'danger',
                  hidden: !writable || needsConfirmation(a),
                  onSelect: () => onDispose(a),
                },
              ]}
            />
          );
        },
      },
    ],
    [canEdit, onOpen, onEdit, onDispose, onConfirmLegacy, t],
  );

  return (
    <div className="space-y-5">
      <section aria-label={t('fixedAssetRegister.summary.label')} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label={t('fixedAssetRegister.summary.active')}
          icon={Building2}
          loading={kpiLoading}
          value={totals ? formatNumber(totals.count) : '—'}
          hint={t('fixedAssetRegister.summary.activeHint')}
        />
        <StatCard
          label={t('fixedAssetRegister.summary.cost')}
          icon={Wallet}
          loading={kpiLoading}
          value={kpiMoney(totals?.cost)}
          valueTitle={totals ? formatRupiah(totals.cost) : undefined}
          hint={totals ? formatRupiah(totals.cost) : undefined}
        />
        <StatCard
          label={t('fixedAssetRegister.summary.accumulated')}
          icon={TrendingDown}
          loading={kpiLoading}
          value={kpiMoney(totals?.accumulated)}
          valueTitle={totals ? formatRupiah(totals.accumulated) : undefined}
          hint={totals ? formatRupiah(totals.accumulated) : undefined}
        />
        <StatCard
          label={t('fixedAssetRegister.summary.bookValue')}
          icon={BookOpen}
          loading={kpiLoading}
          value={kpiMoney(totals?.bookValue)}
          valueTitle={totals ? formatRupiah(totals.bookValue) : undefined}
          hint={totals ? formatRupiah(totals.bookValue) : undefined}
        />
      </section>

      {legacyCount > 0 && (
        <section
          aria-label={t('fixedAssetRegister.legacy.label')}
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/30 bg-warning-subtle px-3 py-2.5 text-sm text-warning-text"
        >
          <p className="min-w-0 flex-1 basis-60">{t('fixedAssetRegister.legacy.summary', { count: legacyCount })}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => list.setFilter('acquisitionSource', LEGACY_SOURCE)}>
              {t('fixedAssetRegister.legacy.show')}
            </Button>
            {onConfirmLegacyList && (
              <Button variant="outline" size="sm" onClick={onConfirmLegacyList}>
                <Upload aria-hidden />
                {t('fixedAssetRegister.legacy.viaCsv')}
              </Button>
            )}
          </div>
        </section>
      )}

      <div className="space-y-3">
        <FilterBar
          list={list}
          searchLabel={t('fixedAssetRegister.filters.searchLabel')}
          searchPlaceholder={t('fixedAssetRegister.filters.searchPlaceholder')}
          status={{ options: STATUS_FILTER }}
          dateRange={{ label: t('fixedAssetRegister.filters.dateRange') }}
        >
          <ComboboxFilter
            label={t('fixedAssetRegister.filters.category')}
            allLabel={t('fixedAssetRegister.filters.allCategories')}
            searchPlaceholder={t('fixedAssetRegister.filters.categorySearch')}
            value={list.filters.category}
            onChange={(v) => list.setFilter('category', v)}
            options={categoryOptions}
            loading={categoriesQuery.isLoading}
            className="w-[calc(50%-0.25rem)] sm:w-48"
          />
          <ComboboxFilter
            label={t('assetAcquisition.source')}
            allLabel={t('fixedAssetRegister.filters.allSources')}
            value={list.filters.acquisitionSource}
            onChange={(v) => list.setFilter('acquisitionSource', v)}
            options={sourceOptions}
            className="w-[calc(50%-0.25rem)] sm:w-48"
          />
        </FilterBar>

        <DataTable
          {...listTableProps(list, assetsQuery.data?.total)}
          label={t('fixedAssetRegister.table.label')}
          itemLabel={t('fixedAssetRegister.table.itemLabel')}
          columns={columns}
          data={assetsQuery.data?.data}
          getRowId={(row) => row.id}
          loading={assetsQuery.isLoading}
          fetching={assetsQuery.isFetching && assetsQuery.isPlaceholderData}
          error={assetsQuery.error}
          onRetry={() => assetsQuery.refetch()}
          onRowClick={onOpen}
          density={density}
          onDensityChange={setDensity}
          empty={{
            title: t('fixedAssetRegister.empty.title'),
            description: t('fixedAssetRegister.empty.description'),
            action: canEdit ? (
              <Button size="sm" onClick={onCreate}>
                <Plus aria-hidden />
                {t('fixedAssetRegister.empty.action')}
              </Button>
            ) : undefined,
          }}
        />
      </div>
    </div>
  );
}
