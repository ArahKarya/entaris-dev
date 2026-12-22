import i18n from '@/i18n';

type Level = { label: string; variant: 'success' | 'warning' | 'danger' | 'neutral' };

/** The status badge: an inactive item is marked inactive, never given a reorder level. */
export function stockLevel(current: number, min: number, isActive = true): Level | null {
  if (!isActive) return { label: i18n.t('topItemsByStock.level.inactive', { ns: 'dashboard' }), variant: 'neutral' };
  if (min <= 0) return null;
  if (current > min * 2) return { label: i18n.t('topItemsByStock.level.safe', { ns: 'dashboard' }), variant: 'success' };
  if (current > min) return { label: i18n.t('topItemsByStock.level.low', { ns: 'dashboard' }), variant: 'warning' };
  return { label: i18n.t('topItemsByStock.level.critical', { ns: 'dashboard' }), variant: 'danger' };
}
