/** Question before the same tax (vehicle, type, year) is recorded or requested again (14.68). */
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared';

interface TaxDuplicateDialogProps {
  /** Text of the refusal; null keeps the dialog closed. */
  message: string | null;
  onClose: () => void;
  /** Sends the same input again with confirmDuplicate. */
  onConfirm: () => void;
}

export function TaxDuplicateDialog({ message, onClose, onConfirm }: TaxDuplicateDialogProps) {
  const { t } = useTranslation('eam');
  return (
    <ConfirmDialog
      open={message !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t('fleet.taxDuplicate.title')}
      description={message}
      confirmLabel={t('fleet.taxDuplicate.confirm')}
      onConfirm={onConfirm}
    />
  );
}
