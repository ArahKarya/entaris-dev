/**
 * Catches up months of depreciation that were never charged (closed or missing fiscal year, before the
 * cut-over date) against retained earnings: one journal per month in the open period. Needs
 * journal.control. Months that may be part of the opening balance are asked about again (409).
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { Field } from '@/components/shared';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { JournalPreview } from './JournalPreview';
import { DEPRECIATION_MAY_BE_IN_OPENING, invalidateAssetPostings, periodMonth, type DepreciationMonth } from './disposal';
import { apiError, apiErrorCode } from './errors';
import { accountText, monthLabel } from './fixed-asset-utils';
import { FIXED_ASSET_ENDPOINT, type FixedAssetRow } from './types';

/** Same limits as the server's DepreciationArrearsSchema. */
const REASON_MIN = 5;
const REASON_MAX = 500;

interface DepreciationArrearsDialogProps {
  asset: FixedAssetRow;
  months: readonly DepreciationMonth[];
  onClose: () => void;
  onPosted?: () => void;
}

export function DepreciationArrearsDialog({ asset, months, onClose, onPosted }: DepreciationArrearsDialogProps) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  /** The server's question about the opening balance; answered with `confirmed`. */
  const [question, setQuestion] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');

  const chosen = months.filter((m) => !excluded.has(m.entryId));
  const total = chosen.reduce((sum, m) => sum + Number(m.amount), 0);
  const reasonError = touched && reason.trim().length < REASON_MIN ? t('depreciationArrearsDialog.reasonError', { min: REASON_MIN }) : undefined;

  const { key: idempotencyKey } = useIdempotencyKey(asset.id);
  const post = useMutation({
    mutationFn: async () =>
      (
        await api.post<{ posted: number }>(
          `${FIXED_ASSET_ENDPOINT}/${asset.id}/depreciation/arrears`,
          { entryIds: chosen.map((m) => m.entryId), counter: 'RETAINED_EARNINGS', reason: reason.trim(), confirmNotInOpening: confirmed },
          { idempotencyKey },
        )
      ).data,
    onSuccess: (d) => {
      toast.success(t('depreciationArrearsDialog.posted', { count: d.posted }));
      invalidateAssetPostings(qc);
      onPosted?.();
      onClose();
    },
    onError: (err) => {
      const message = apiError(err, t('depreciationArrearsDialog.failed'));
      if (apiErrorCode(err) === DEPRECIATION_MAY_BE_IN_OPENING) setQuestion(message);
      else setError(message);
    },
  });

  const toggle = (entryId: string, include: boolean) => {
    setExcluded((prev) => new Set(include ? [...prev].filter((id) => id !== entryId) : [...prev, entryId]));
    // The answer covered the months chosen at that time.
    setQuestion('');
    setConfirmed(false);
  };

  const submit = () => {
    setError('');
    setTouched(true);
    if (reason.trim().length >= REASON_MIN) post.mutate();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !post.isPending && onClose()}>
      <DialogContent hideClose={post.isPending}>
        <DialogHeader>
          <DialogTitle>{t('depreciationArrearsDialog.title')}</DialogTitle>
          <DialogDescription>{t('depreciationArrearsDialog.description', { number: asset.assetNumber, name: asset.name })}</DialogDescription>
        </DialogHeader>

        <fieldset className="min-w-0 space-y-1.5" disabled={post.isPending}>
          <legend className="text-sm font-medium text-foreground">{t('depreciationArrearsDialog.months')}</legend>
          <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-md border border-border">
            {months.map((m) => (
              <li key={m.entryId}>
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm">
                  <Checkbox checked={!excluded.has(m.entryId)} onCheckedChange={(checked) => toggle(m.entryId, checked === true)} disabled={post.isPending} />
                  <span className="flex-1 text-foreground">{monthLabel(periodMonth(m.periodDate))}</span>
                  <span className="num text-foreground">{formatRupiah(m.amount)}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>

        <JournalPreview
          lines={[
            { side: 'DR', account: t('depreciationArrearsDialog.retainedEarnings'), amount: formatRupiah(total) },
            { side: 'CR', account: accountText(asset.accumulatedDepAccount), amount: formatRupiah(total) },
          ]}
          note={t('depreciationArrearsDialog.note', { count: chosen.length })}
        />

        <Field label={t('depreciationArrearsDialog.reason')} required error={reasonError}>
          <Textarea
            rows={2}
            maxLength={REASON_MAX}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onBlur={() => setTouched(true)}
            placeholder={t('depreciationArrearsDialog.reasonPlaceholder')}
            disabled={post.isPending}
          />
        </Field>

        {question && (
          <div role="alert" className="space-y-2 rounded-md border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
            <p>{question}</p>
            <label className="flex cursor-pointer items-start gap-2 font-medium">
              <Checkbox className="mt-0.5" checked={confirmed} onCheckedChange={(checked) => setConfirmed(checked === true)} disabled={post.isPending} />
              <span>{t('depreciationArrearsDialog.confirmNotInOpening')}</span>
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="flex items-start gap-2 text-sm text-danger-text">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {error}
          </p>
        )}

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={post.isPending}>
              {t('depreciationArrearsDialog.cancel')}
            </Button>
          </DialogClose>
          <Button onClick={submit} loading={post.isPending} disabled={chosen.length === 0 || (question !== '' && !confirmed)}>
            {t('depreciationArrearsDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
