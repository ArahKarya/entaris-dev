/** VAT status of an item or service; empty while nobody has answered. */
import { useTranslation } from 'react-i18next';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { VAT_STATUSES, isVatStatus, type VatStatus } from './vat-status';

const NONE = '__none';

interface VatStatusSelectProps {
  value: VatStatus | null;
  onChange: (value: VatStatus | null) => void;
  /** Leave out the empty choice. */
  required?: boolean;
  id?: string;
}

export function VatStatusSelect({ value, onChange, required, ...control }: VatStatusSelectProps) {
  const { t } = useTranslation('vat');
  return (
    <Select value={value ?? (required ? '' : NONE)} onValueChange={(v) => onChange(isVatStatus(v) ? v : null)}>
      <SelectTrigger {...control}>
        <SelectValue placeholder={t('item.none')} />
      </SelectTrigger>
      <SelectContent>
        {!required && <SelectItem value={NONE}>{t('item.none')}</SelectItem>}
        {VAT_STATUSES.map((status) => (
          <SelectItem key={status} value={status}>{t(`item.${status}`)}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
