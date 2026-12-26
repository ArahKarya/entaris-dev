/** Header button of the Kendaraan, Gedung and Peralatan pages: opens the new asset form of Daftar Aset (14.112). */
import { Link } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { can } from '@/lib/permissions';
import { NEW_ASSET_PARAM } from './asset-model';

export function AddAssetLink({ kind }: { kind: 'vehicle' | 'building' | 'equipment' }) {
  const { t } = useTranslation('eam');
  if (!can('ga_assets', 'edit')) return null;
  return (
    <Button asChild>
      <Link to={`/ga/assets?${NEW_ASSET_PARAM}=1`} title={t('assets.addLink.hint')}>
        <Plus aria-hidden />
        {t(`assets.addLink.${kind}`)}
      </Link>
    </Button>
  );
}
