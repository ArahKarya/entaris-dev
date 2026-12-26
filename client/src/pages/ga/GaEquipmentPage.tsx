/**
 * Equipment assets (/ga/equipment) with equipment data (1-1, upserted) and calibration logs.
 * The list marks calibrations due soon or overdue. Writes need ga_equipment edit.
 */
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueries, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { ClipboardCheck, Pencil, Plus, QrCode, Save, ScanLine, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { can } from '@/lib/permissions';
import { formatDate, formatRupiah } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfirmDialog, DataTable, DateInput, EmptyState, Field, PageHeader, RowActions, StatusBadge, withValidDates } from '@/components/shared';
import { AssetPhotoSection } from '@/components/AssetPhotoSection';
import GaAssetQRModal from '@/components/GaAssetQRModal';
import { FormNumberInput } from '@/components/ui/number-input';
import {
  CALIBRATION_MODE_OPTIONS,
  CALIBRATION_RESULT_OPTIONS,
  WEIGHING_UNIT_OPTIONS,
  apiErrorMessage,
  calibrationState,
  numOrNull,
  optionLabel,
  type AssetRow,
  type CalibrationStatus,
} from '@/components/ga/assets/asset-model';
import { DueMarker, Section, TableSection } from '@/components/ga/assets/asset-ui';
import { AddAssetLink } from '@/components/ga/assets/AddAssetLink';
import { AssetPickerList } from '@/components/ga/assets/AssetPickerList';
import { OptionSelect } from '@/components/ga/assets/OptionSelect';
import { CalibrationFormSheet, type CalibrationLog } from '@/components/ga/assets/CalibrationFormSheet';
import { useAssetSelection } from '@/components/ga/assets/useAssetSelection';
import { scrollBehavior } from '@/lib/motion';
import { useTranslation } from 'react-i18next';

/** Equipment markers are fetched per asset; cap the fan-out for very long lists. */
const MARKER_LIMIT = 40;
const UNIT_OPTIONS = WEIGHING_UNIT_OPTIONS.map((u) => ({ value: u, label: u }));

interface EquipmentData extends CalibrationStatus {
  maxCapacity: string | number | null;
  unit: string | null;
  accuracy: string | number | null;
  classLabel: string | null;
  defaultCalibrator: string | null;
  intervalMonths: number | null;
  notes: string | null;
}

interface EquipForm {
  maxCapacity: string;
  unit: string;
  accuracy: string;
  classLabel: string;
  defaultCalibrator: string;
  intervalMonths: string;
  lastCalibratedAt: string;
  notes: string;
}

function toForm(e: EquipmentData | null | undefined): EquipForm {
  return {
    maxCapacity: e?.maxCapacity != null ? String(e.maxCapacity) : '',
    unit: e?.unit ?? '',
    accuracy: e?.accuracy != null ? String(e.accuracy) : '',
    classLabel: e?.classLabel ?? '',
    defaultCalibrator: e?.defaultCalibrator ?? '',
    intervalMonths: e?.intervalMonths != null ? String(e.intervalMonths) : '12',
    lastCalibratedAt: e?.lastCalibratedAt ? e.lastCalibratedAt.slice(0, 10) : '',
    notes: e?.notes ?? '',
  };
}

/** Fresh server data in a form that is being filled in: typed fields stay, the others follow the server. */
function mergeForm(typed: EquipForm, before: EquipForm, fresh: EquipForm): EquipForm {
  const keys = Object.keys(fresh) as Array<keyof EquipForm>;
  return Object.fromEntries(keys.map((k) => [k, typed[k] === before[k] ? fresh[k] : typed[k]])) as unknown as EquipForm;
}

const equipKey = (id: string | null) => ['ga-equipment', id];
const fetchEquipment = async (id: string) => (await api.get<EquipmentData | null>(`/ga/equipment/assets/${id}`)).data ?? null;

export const GaEquipmentPage = () => {
  const { t } = useTranslation('eam');
  const queryClient = useQueryClient();
  const canEdit = can('ga_equipment', 'edit');
  const canEditAssets = can('ga_assets', 'edit');
  const detailRef = useRef<HTMLDivElement>(null);
  const [calSheet, setCalSheet] = useState<{ log?: CalibrationLog } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CalibrationLog | null>(null);
  const [showQr, setShowQr] = useState(false);

  const assetsQuery = useQuery({
    queryKey: ['ga-assets', 'kind', 'equipment'],
    queryFn: async () =>
      (await api.get<AssetRow[]>('/ga/assets', { params: { limit: 500, categoryKind: 'equipment' } })).data,
  });
  const assets = assetsQuery.data;
  const assetIds = useMemo(() => assets?.map((a) => a.id), [assets]);
  const { selectedId, select } = useAssetSelection(assetIds);
  const selectedAsset = assets?.find((a) => a.id === selectedId) ?? null;

  // Per-asset equipment data for the list markers (same cache as the detail).
  const markerQueries = useQueries({
    queries: (assets ?? []).slice(0, MARKER_LIMIT).map((a) => ({
      queryKey: equipKey(a.id),
      queryFn: () => fetchEquipment(a.id),
      staleTime: 60_000,
    })),
  });
  const equipByAsset = new Map((assets ?? []).slice(0, MARKER_LIMIT).map((a, i) => [a.id, markerQueries[i]?.data]));

  const assetDetail = useQuery<AssetRow>({
    queryKey: ['ga-asset-detail', selectedId],
    queryFn: async () => (await api.get(`/ga/assets/${selectedId}`)).data,
    enabled: !!selectedId,
  });

  const equipQuery = useQuery({
    queryKey: equipKey(selectedId),
    queryFn: () => fetchEquipment(selectedId as string),
    enabled: !!selectedId,
  });

  const logsQuery = useQuery({
    queryKey: ['ga-calibration', selectedId],
    queryFn: async () => {
      const res = await api.get(`/ga/equipment/assets/${selectedId}/calibration-logs`);
      return (res.data?.data ?? res.data ?? []) as CalibrationLog[];
    },
    enabled: !!selectedId,
  });

  const refreshCalibration = () => {
    queryClient.invalidateQueries({ queryKey: ['ga-calibration', selectedId] });
    queryClient.invalidateQueries({ queryKey: equipKey(selectedId) });
  };
  const deleteLog = useMutation({
    mutationFn: (lid: string) => api.delete(`/ga/equipment/assets/${selectedId}/calibration-logs/${lid}`),
    onSuccess: () => {
      toast.success(t('equipment.logDeleted'));
      refreshCalibration();
    },
    onError: (e) => toast.error(apiErrorMessage(e, t('equipment.logDeleteFailed'))),
  });

  const onSelect = (a: AssetRow) => {
    select(a.id);
    if (window.matchMedia('(max-width: 1023px)').matches) {
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' }));
    }
  };

  const logColumns = useMemo<ColumnDef<CalibrationLog>[]>(
    () => [
      {
        id: 'tanggal',
        header: t('shared.date'),
        meta: { cellClassName: 'num whitespace-nowrap' },
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <span>{formatDate(row.original.tanggal)}</span>
            <span className="text-xs text-muted-foreground md:hidden">{row.original.lembaga}</span>
          </div>
        ),
      },
      {
        id: 'lembaga',
        header: t('equipment.lab'),
        meta: { hideBelow: 'md', cellClassName: 'min-w-40' },
        cell: ({ row }) => (
          <div className="min-w-0">
            <p className="text-foreground">{row.original.lembaga}</p>
            <p className="text-xs text-muted-foreground">{optionLabel(CALIBRATION_MODE_OPTIONS, row.original.mode)}</p>
          </div>
        ),
      },
      {
        id: 'noSertifikat',
        header: t('equipment.certNo'),
        meta: { hideBelow: 'lg', cellClassName: 'num font-mono text-xs' },
        cell: ({ row }) => row.original.noSertifikat,
      },
      {
        id: 'hasil',
        header: t('equipment.result'),
        cell: ({ row }) => {
          const r = CALIBRATION_RESULT_OPTIONS.find((o) => o.value === row.original.hasil);
          return <StatusBadge label={r?.label ?? row.original.hasil} tone={r?.tone ?? 'neutral'} />;
        },
      },
      {
        id: 'validUntil',
        header: t('equipment.validUntil'),
        meta: { hideBelow: 'sm', cellClassName: 'num whitespace-nowrap text-muted-foreground' },
        cell: ({ row }) => formatDate(row.original.validUntil),
      },
      {
        id: 'biaya',
        header: () => (
          <>
            {t('equipment.cost')} <span className="normal-case">(Rp)</span>
          </>
        ),
        meta: { align: 'right' },
        cell: ({ row }) => (row.original.biaya != null ? formatRupiah(row.original.biaya, { symbol: false }) : '—'),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">{t('shared.actions')}</span>,
        meta: { align: 'right', headerClassName: 'w-12', cellClassName: 'w-12 py-0' },
        cell: ({ row }) => (
          <RowActions
            label={t('equipment.logActionsFor', { date: formatDate(row.original.tanggal) })}
            actions={[
              { label: t('shared.edit'), icon: Pencil, hidden: !canEdit, onSelect: () => setCalSheet({ log: row.original }) },
              { label: t('shared.delete'), icon: Trash2, tone: 'danger', hidden: !canEdit, onSelect: () => setDeleteTarget(row.original) },
            ]}
          />
        ),
      },
    ],
    [canEdit, t],
  );

  const equip = equipQuery.data;
  const due = calibrationState(equip);

  return (
    <div className="space-y-5 pb-8">
      <PageHeader
        title={t('equipment.title')}
        description={t('equipment.description')}
        actions={<AddAssetLink kind="equipment" />}
      />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[320px_minmax(0,1fr)]">
        <AssetPickerList
          label={t('equipment.listLabel')}
          assets={assets ?? []}
          loading={assetsQuery.isLoading}
          error={assetsQuery.error}
          onRetry={() => assetsQuery.refetch()}
          selectedId={selectedId}
          onSelect={onSelect}
          searchPlaceholder={t('equipment.searchPlaceholder')}
          renderMarker={(a) => <DueMarker info={calibrationState(equipByAsset.get(a.id))} hideOk className="mt-0.5" />}
          empty={{
            title: t('equipment.emptyTitle'),
            description: t('equipment.emptyDescription'),
            action: canEditAssets ? (
              <Button asChild size="sm" variant="outline">
                <Link to="/ga/assets">{t('equipment.openAssets')}</Link>
              </Button>
            ) : undefined,
          }}
        />

        <div ref={detailRef} className="min-w-0 scroll-mt-20 space-y-5">
          {!selectedAsset ? (
            assetsQuery.isLoading ? (
              <Skeleton className="h-64 w-full" />
            ) : (
              <div className="rounded-lg border border-border bg-card">
                <EmptyState icon={ScanLine} title={t('equipment.pickTitle')} description={t('equipment.pickDescription')} />
              </div>
            )
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
                <div className="min-w-0">
                  <p className="num font-mono text-xs text-muted-foreground">{selectedAsset.code}</p>
                  <h2 className="break-words text-base font-semibold text-foreground">{selectedAsset.name}</h2>
                  <p className="text-xs text-muted-foreground">
                    {[selectedAsset.category?.name, selectedAsset.branch?.name, selectedAsset.location].filter(Boolean).join(' · ')}
                  </p>
                  <div className="mt-1.5 text-sm text-foreground">
                    {equipQuery.isLoading ? (
                      <Skeleton className="h-4 w-48" />
                    ) : equip && due ? (
                      <span className="flex flex-wrap items-center gap-x-2">
                        <span>
                          {equip.nextCalibrationDue ? t('equipment.nextCalibration') : t('equipment.data.lastCalibrated')}{' '}
                          <span className="num font-medium">{formatDate(equip.nextCalibrationDue ?? equip.lastCalibratedAt)}</span>
                        </span>
                        <DueMarker info={due} />
                      </span>
                    ) : (
                      <span className="text-muted-foreground">{t('equipment.noDue')}</span>
                    )}
                  </div>
                </div>
                <Button variant="outline" onClick={() => setShowQr(true)} disabled={!assetDetail.data}>
                  <QrCode aria-hidden />
                  {t('equipment.qr')}
                </Button>
              </div>

              <EquipmentDataSection key={selectedAsset.id} assetId={selectedAsset.id} canEdit={canEdit} query={equipQuery} />

              <TableSection
                title={t('equipment.history')}
                icon={<ClipboardCheck />}
                actions={
                  canEdit && (
                    <Button size="sm" onClick={() => setCalSheet({})}>
                      <Plus aria-hidden />
                      {t('equipment.addLog')}
                    </Button>
                  )
                }
              >
                <DataTable
                  label={t('equipment.historyOf', { name: selectedAsset.name })}
                  itemLabel={t('equipment.logItem')}
                  columns={logColumns}
                  data={logsQuery.data}
                  getRowId={(r) => r.id}
                  loading={logsQuery.isLoading}
                  error={logsQuery.error}
                  onRetry={() => logsQuery.refetch()}
                  stickyHeader={false}
                  empty={{
                    title: t('equipment.noLogs'),
                    description: t('equipment.noLogsDescription'),
                  }}
                />
              </TableSection>

              <AssetPhotoSection assetId={selectedAsset.id} canEdit={canEdit} />
            </>
          )}
        </div>
      </div>

      {calSheet && selectedId && (
        <CalibrationFormSheet
          assetId={selectedId}
          log={calSheet.log}
          defaultLembaga={equip?.defaultCalibrator}
          onClose={() => setCalSheet(null)}
          onSaved={() => {
            setCalSheet(null);
            refreshCalibration();
          }}
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        tone="danger"
        title={t('equipment.deleteTitle')}
        description={t('equipment.deleteDescription', { date: formatDate(deleteTarget?.tanggal), cert: deleteTarget?.noSertifikat ?? '' })}
        confirmLabel={t('shared.confirmDelete')}
        loading={deleteLog.isPending}
        onConfirm={() => (deleteTarget ? deleteLog.mutateAsync(deleteTarget.id) : undefined)}
      />

      <GaAssetQRModal isOpen={showQr} onClose={() => setShowQr(false)} asset={assetDetail.data ?? null} />
    </div>
  );
};

// Equipment data (1-1, upsert)

interface EquipmentDataSectionProps {
  assetId: string;
  canEdit: boolean;
  query: { data: EquipmentData | null | undefined; isLoading: boolean; isError: boolean; refetch: () => unknown };
}

function EquipmentDataSection({ assetId, canEdit, query }: EquipmentDataSectionProps) {
  const { t } = useTranslation('eam');
  const queryClient = useQueryClient();
  const [form, setForm] = useState<EquipForm>(() => toForm(query.data ?? null));
  const [dirty, setDirty] = useState(false);
  // Fresh server data goes into the form (render-phase sync), without the fields the user has typed: a new
  // calibration log also loads the equipment again.
  const [syncedData, setSyncedData] = useState(query.data);
  if (query.data !== undefined && query.data !== syncedData) {
    setSyncedData(query.data);
    setForm(dirty ? mergeForm(form, toForm(syncedData), toForm(query.data)) : toForm(query.data));
  }

  const set = (k: keyof EquipForm, v: string) => {
    setForm((f) => ({ ...f, [k]: v }));
    setDirty(true);
  };

  const save = useMutation({
    mutationFn: () =>
      api.put<EquipmentData>(`/ga/equipment/assets/${assetId}`, {
        maxCapacity: numOrNull(form.maxCapacity),
        unit: form.unit || null,
        accuracy: numOrNull(form.accuracy),
        classLabel: form.classLabel || null,
        defaultCalibrator: form.defaultCalibrator || null,
        intervalMonths: numOrNull(form.intervalMonths) ?? 12,
        lastCalibratedAt: form.lastCalibratedAt || null,
        notes: form.notes || null,
      }),
    onSuccess: ({ data }) => {
      toast.success(t('equipment.data.saved'));
      // The server may keep the date of a newer calibration log instead of the typed one.
      setForm(toForm(data));
      setDirty(false);
      queryClient.invalidateQueries({ queryKey: equipKey(assetId) });
    },
    onError: (e) => toast.error(apiErrorMessage(e, t('equipment.data.saveFailed'))),
  });

  const ro = !canEdit;

  return (
    <Section
      title={t('equipment.data.title')}
      icon={<ScanLine />}
      actions={
        canEdit && (
          <Button size="sm" onClick={withValidDates(() => save.mutate())} loading={save.isPending} disabled={!dirty || query.isLoading}>
            <Save aria-hidden />
            {t('shared.save')}
          </Button>
        )
      }
    >
      {query.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : query.isError ? (
        <EmptyState
          kind="error"
          compact
          action={
            <Button variant="outline" size="sm" onClick={() => query.refetch()}>
              {t('equipment.data.retry')}
            </Button>
          }
        />
      ) : (
        <div className="space-y-4">
          {!query.data && (
            <p className="text-sm text-muted-foreground">{canEdit ? t('equipment.data.emptyEditable') : t('equipment.data.empty')}</p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label={t('equipment.data.maxCapacity')}>
              <FormNumberInput value={form.maxCapacity} onChange={(e) => set('maxCapacity', e.target.value)} disabled={ro} min={0} step="0.001" className="num text-right" />
            </Field>
            <Field label={t('equipment.data.unit')}>
              <OptionSelect value={form.unit} onChange={(v) => set('unit', v)} options={UNIT_OPTIONS} noneLabel={t('equipment.data.notFilled')} disabled={ro} />
            </Field>
            <Field label={t('equipment.data.accuracy')}>
              <FormNumberInput value={form.accuracy} onChange={(e) => set('accuracy', e.target.value)} disabled={ro} min={0} step="0.0001" className="num text-right" />
            </Field>
            <Field label={t('equipment.data.class')}>
              <Input value={form.classLabel} onChange={(e) => set('classLabel', e.target.value)} disabled={ro} maxLength={50} />
            </Field>
            <Field label={t('equipment.data.defaultLab')}>
              <Input value={form.defaultCalibrator} onChange={(e) => set('defaultCalibrator', e.target.value)} disabled={ro} maxLength={200} />
            </Field>
            <Field label={t('equipment.data.interval')}>
              <FormNumberInput value={form.intervalMonths} onChange={(e) => set('intervalMonths', e.target.value)} disabled={ro} min={1} step="1" className="num" />
            </Field>
            <Field label={t('equipment.data.lastCalibrated')} hint={t('equipment.data.lastCalibratedHint')}>
              {(control) => (
                <DateInput id={control.id} value={form.lastCalibratedAt} onChange={(v) => set('lastCalibratedAt', v)} disabled={ro} />
              )}
            </Field>
            <Field label={t('shared.notes')} className="sm:col-span-2">
              <Input value={form.notes} onChange={(e) => set('notes', e.target.value)} disabled={ro} />
            </Field>
          </div>
        </div>
      )}
    </Section>
  );
}
