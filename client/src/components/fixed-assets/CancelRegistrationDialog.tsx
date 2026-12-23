/** Takes a mistaken registration back before its first depreciation (E8-R4). Needs doc.cancel. */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog, Field } from '@/components/shared';
import { LEGACY_SOURCE } from './acquisition';
import { invalidateAssetPostings } from './disposal';
import { apiError } from './errors';
import { FIXED_ASSET_ENDPOINT, type FixedAssetRow } from './types';

/** Same limit as the server's CancelReasonSchema. */
const REASON_MAX = 500;

export function CancelRegistrationDialog({ asset, onClose }: { asset: FixedAssetRow; onClose: () => void }) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: () => api.post(`${FIXED_ASSET_ENDPOINT}/${asset.id}/cancel-registration`, reason.trim() ? { reason: reason.trim() } : {}),
    onSuccess: () => {
      toast.success(t('cancelRegistrationDialog.cancelled'));
      invalidateAssetPostings(qc);
      qc.invalidateQueries({ queryKey: ['ga-assets'] });
      qc.invalidateQueries({ queryKey: ['ga-asset-detail'] });
    },
    onError: (err) => toast.error(apiError(err, t('cancelRegistrationDialog.failed'))),
  });
  // Only a journal the registration posted itself is voided; an old asset has none.
  const isPosted = !!asset.acquisitionJournalEntry && ['NEW_JOURNAL', 'OPENING'].includes(asset.acquisitionSource);
  const effect = isPosted ? 'effectVoid' : asset.acquisitionSource === LEGACY_SOURCE ? 'effectNone' : 'effectKeep';

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      tone="danger"
      title={t('cancelRegistrationDialog.title')}
      description={t('cancelRegistrationDialog.description', { number: asset.assetNumber, name: asset.name })}
      confirmLabel={t('cancelRegistrationDialog.confirm')}
      loading={cancel.isPending}
      onConfirm={() => cancel.mutateAsync()}
    >
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          {t(`cancelRegistrationDialog.${effect}`, { journal: asset.acquisitionJournalEntry?.entryNumber ?? '' })}
        </p>
        <Field label={t('cancelRegistrationDialog.reason')}>
          <Textarea
            rows={2}
            maxLength={REASON_MAX}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('cancelRegistrationDialog.reasonPlaceholder')}
            disabled={cancel.isPending}
          />
        </Field>
      </div>
    </ConfirmDialog>
  );
}
