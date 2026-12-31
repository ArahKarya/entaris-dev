/** The Customer whose consigned goods a stock count or a production run is about; empty = our own goods. */
import { useTranslation } from 'react-i18next';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { usePartyPicker } from '@/hooks/usePartyPicker';

export interface ConsignmentOwner { id: string; name: string }

interface Props {
  label: string;
  hint?: string;
  error?: string;
  value: string;
  /** The owner on the document being edited. */
  known?: ConsignmentOwner | null;
  onChange: (ownerId: string) => void;
}

export function ConsignmentOwnerField({ label, hint, error, value, known, onChange }: Props) {
  const { t } = useTranslation('consignment');
  const { pickerProps } = usePartyPicker({ type: 'Customer', selectedId: value || null, known });
  return (
    <ComboField label={label} hint={hint} error={error} value={value} onChange={onChange} placeholder={t('owner.none')} searchPlaceholder={t('owner.search')} {...pickerProps} />
  );
}
