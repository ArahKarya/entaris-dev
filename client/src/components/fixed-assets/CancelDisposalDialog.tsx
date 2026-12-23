/** Takes a disposal back: its journal is voided and the asset is Active again. Needs doc.cancel. */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog, Field } from '@/components/shared';
import { invalidateAssetPostings } from './disposal';
import { apiError } from './errors';
import { FIXED_ASSET_ENDPOINT, type FixedAssetRow } from './types';

/** Same limit as the server's CancelReasonSchema. */
const REASON_MAX = 500;

export function CancelDisposalDialog({ asset, onClose }: { asset: FixedAssetRow; onClose: () => void }) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: () => api.post(`${FIXED_ASSET_ENDPOINT}/${asset.id}/dispose/cancel`, reason.trim() ? { reason: reason.trim() } : {}),
    onSuccess: () => {
      toast.success(t('cancelDisposalDialog.cancelled'));
      invalidateAssetPostings(qc);
    },
    onError: (err) => toast.error(apiError(err, t('cancelDisposalDialog.failed'))),
  });

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      tone="danger"
      title={t('cancelDisposalDialog.title')}
      description={t('cancelDisposalDialog.description', { name: asset.name, journal: asset.disposalJournalEntry?.entryNumber ?? '' })}
      confirmLabel={t('cancelDisposalDialog.confirm')}
      loading={cancel.isPending}
      onConfirm={() => cancel.mutateAsync()}
    >
      <Field label={t('cancelDisposalDialog.reason')}>
        <Textarea
          rows={2}
          maxLength={REASON_MAX}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t('cancelDisposalDialog.reasonPlaceholder')}
          disabled={cancel.isPending}
        />
      </Field>
    </ConfirmDialog>
  );
}
