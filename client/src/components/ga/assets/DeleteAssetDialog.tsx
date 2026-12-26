/** Asks before an asset is deleted, with the records that go with it (14.66). */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatNumber } from '@/lib/format';
import { ConfirmDialog } from '@/components/shared';
import type { AssetRow } from './asset-model';

/** Kinds of records the server deletes with the asset, in the order shown. */
const DELETED = [
  'vehicleServiceLogs', 'vehicleServiceRequests', 'vehicleTaxes', 'vehicleTaxRequests', 'vehicleInsurances', 'vehicleFuelLogs',
  'vehicleInspections', 'vehicleIncidents', 'vehicleTires', 'vehicleOilLogs', 'buildingRentals', 'calibrationLogs',
  'workOrders', 'maintenanceSchedules', 'photos',
] as const;
/** Records that stay, without an asset. */
const KEPT = ['documents', 'materialRequests'] as const;

type Kind = (typeof DELETED)[number] | (typeof KEPT)[number];
type Counts = Partial<Record<Kind, number>>;

interface DeleteAssetDialogProps {
  asset: Pick<AssetRow, 'id' | 'code' | 'name' | 'status'> | null;
  loading: boolean;
  onClose: () => void;
  onConfirm: (id: string) => Promise<unknown>;
}

export function DeleteAssetDialog({ asset, loading, onClose, onConfirm }: DeleteAssetDialogProps) {
  const { t } = useTranslation('eam');
  const linked = useQuery({
    queryKey: ['ga-asset-detail', asset?.id, 'linked'],
    queryFn: async () => (await api.get<{ _count?: Counts; fixedAsset?: { assetNumber: string } | null }>(`/ga/assets/${asset?.id}`)).data,
    enabled: asset !== null,
    staleTime: 0,
  });
  const parts = (kinds: readonly Kind[]) =>
    kinds.flatMap((kind) => {
      const count = linked.data?._count?.[kind] ?? 0;
      return count > 0 ? [t(`assets.linked.${kind}`, { count, n: formatNumber(count) })] : [];
    });
  const deleted = parts(DELETED);
  const fixedAsset = linked.data?.fixedAsset;
  const kept = [...parts(KEPT), ...(fixedAsset ? [t('assets.linked.fixedAsset', { code: fixedAsset.assetNumber })] : [])];

  return (
    <ConfirmDialog
      open={asset !== null}
      onOpenChange={(open) => !open && onClose()}
      tone="danger"
      title={t('assets.page.deleteTitle')}
      description={t('assets.page.deleteDescription', { code: asset?.code ?? '', name: asset?.name ?? '' })}
      confirmLabel={t('shared.confirmDelete')}
      confirmDisabled={linked.isLoading}
      loading={loading}
      onConfirm={() => (asset ? onConfirm(asset.id) : undefined)}
    >
      <div className="space-y-3 text-sm text-foreground" aria-live="polite">
        {linked.isLoading && <p className="text-muted-foreground">{t('assets.linked.loading')}</p>}
        {linked.isError && <p>{t('assets.linked.unknown')}</p>}
        {deleted.length > 0 && (
          <div>
            <p className="font-medium">{t('assets.linked.deletedTitle')}</p>
            <ul className="mt-1 list-disc pl-5">
              {deleted.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          </div>
        )}
        {kept.length > 0 && <p>{t('assets.linked.kept', { list: kept.join(', ') })}</p>}
        {asset?.status !== 'RETIRED' && <p className="text-muted-foreground">{t('assets.linked.retireHint')}</p>}
      </div>
    </ConfirmDialog>
  );
}
