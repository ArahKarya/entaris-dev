import { useTranslation } from 'react-i18next';
import { Field } from '@/components/shared';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/sales-a/OptionSelect';
import { can } from '@/lib/permissions';
import { NOTE_TYPES, type NoteType } from './deliveryOrderBilling';

const TRANSFER = 'TRANSFER';

interface Props {
  value: NoteType;
  /** A posted note keeps its type. */
  locked: boolean;
  onChange: (type: NoteType) => void;
  /** "Pindah Gudang" is a stock transfer, not a Surat Jalan. */
  onTransfer: () => void;
}

export function DeliveryOrderTypeField({ value, locked, onChange, onTransfer }: Props) {
  const { t } = useTranslation('delivery');
  if (locked) {
    return (
      <Field label={t('type.label')} hint={t('type.locked')}>
        <Input value={t(`types.${value}`)} readOnly />
      </Field>
    );
  }
  const options = [
    ...NOTE_TYPES.map((type) => ({ value: type as string, label: t(`types.${type}`) })),
    ...(can('stock_transfer', 'edit') ? [{ value: TRANSFER, label: t('types.TRANSFER') }] : []),
  ];
  return (
    <Field label={t('type.label')} hint={t(`typeHint.${value}`)}>
      {() => (
        <OptionSelect
          aria-label={t('type.label')}
          value={value}
          onChange={(next) => (next === TRANSFER ? onTransfer() : next && onChange(next as NoteType))}
          options={options}
        />
      )}
    </Field>
  );
}
