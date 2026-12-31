/** On an approval request: the run is valued by hand below the calculated cost, by how much and why. */
import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';

export function LoweredHppNotice({ variance, reason }: { variance: string; reason?: string | null }) {
  const { t } = useTranslation('production');
  return (
    <div className="rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">
      <p className="font-semibold">{t('loweredHpp.title', { variance: formatRupiah(variance) })}</p>
      {reason && <p className="mt-0.5 break-words">{t('loweredHpp.reason', { reason })}</p>}
    </div>
  );
}
