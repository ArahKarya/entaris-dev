/** On a stock count draft of which an agent sent lines (server: `lewatAira`). */
import { useTranslation } from 'react-i18next';
import { AiraIcon } from '@/components/shell/AiraIcon';

export function ViaAiraLabel() {
  const { t } = useTranslation('inventory');
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <AiraIcon size={12} /> {t('opnameDraft.viaAira')}
    </span>
  );
}
