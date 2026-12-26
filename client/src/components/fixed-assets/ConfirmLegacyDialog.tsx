/**
 * Confirms an old asset (E8-R4): its cost is in the ledger as an opening balance or in a purchase journal.
 * Needs journal.control. Posts nothing, except closed months the user asks to catch up.
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatRupiah, toNumber } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/shared';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import {
  answerPayload, CLOSED_MONTHS_UNDECIDED, CONFIRMATION_SOURCES, EMPTY_SOURCE, OPENING_REMAINING_MONTHS_REQUIRED, sourceErrors, type SourceValue,
} from './acquisition';
import { AcquisitionSourceFields } from './AcquisitionSourceFields';
import { invalidateAssetPostings } from './disposal';
import { ServerQuestionBox } from './ServerQuestionBox';
import { useServerQuestion } from './useServerQuestion';
import { FIXED_ASSET_ENDPOINT, type FixedAssetRow } from './types';

export function ConfirmLegacyDialog({ asset, onClose }: { asset: FixedAssetRow; onClose: () => void }) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const [source, setSource] = useState<SourceValue>(EMPTY_SOURCE);
  const [accumulated, setAccumulated] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const isDepreciated = asset.depreciationMethod !== 'none';
  const isOpening = source.source === 'OPENING';
  const cost = toNumber(asset.acquisitionCost) ?? 0;
  const posted = toNumber(asset.accumulatedDepreciation) ?? 0;
  const opening = isDepreciated ? accumulated : 0;
  const problems = {
    // The opening of an old asset is always in the ledger already.
    ...sourceErrors(t, { ...source, openingJournal: 'IN_GL' }),
    ...(isOpening && opening === null ? { accumulated: t('assetAcquisition.errors.openingAccumulated') } : {}),
  };
  const shown: Partial<typeof problems> = submitted ? problems : {};

  const body = {
    acquisitionSource: source.source,
    ...(isOpening ? { openingAccumulated: opening } : { acquisitionJournalEntryId: source.journalId }),
  };
  const question = useServerQuestion(JSON.stringify(body), [CLOSED_MONTHS_UNDECIDED, OPENING_REMAINING_MONTHS_REQUIRED]);
  const { key: idempotencyKey } = useIdempotencyKey(asset.id);
  const confirm = useMutation({
    mutationFn: () =>
      api.post(`${FIXED_ASSET_ENDPOINT}/${asset.id}/confirm-legacy`, { ...body, ...answerPayload(question.codes, question.answer) }, { idempotencyKey }),
    onSuccess: () => {
      toast.success(t('confirmLegacyDialog.confirmed', { number: asset.assetNumber }));
      invalidateAssetPostings(qc);
      onClose();
    },
    onError: (err) => question.onError(err, t('confirmLegacyDialog.failed')),
  });

  const submit = () => {
    setSubmitted(true);
    question.clearError();
    if (Object.keys(problems).length === 0) confirm.mutate();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !confirm.isPending && onClose()}>
      <DialogContent hideClose={confirm.isPending}>
        <DialogHeader>
          <DialogTitle>{t('confirmLegacyDialog.title')}</DialogTitle>
          <DialogDescription>{t('confirmLegacyDialog.description', { number: asset.assetNumber, name: asset.name })}</DialogDescription>
        </DialogHeader>

        <dl className="space-y-1.5 rounded-md border border-border px-3 py-2.5 text-sm">
          {[
            { label: t('fixedAssetDetailSheet.figures.cost'), value: cost },
            { label: t('confirmLegacyDialog.posted'), value: posted },
            ...(isOpening && opening !== null ? [{ label: t('confirmLegacyDialog.bookValue'), value: cost - posted - opening }] : []),
          ].map((row) => (
            <div key={row.label} className="flex justify-between gap-3">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="num text-foreground">{formatRupiah(row.value)}</dd>
            </div>
          ))}
        </dl>

        <fieldset disabled={confirm.isPending} className="grid min-w-0 gap-4">
          <AcquisitionSourceFields
            sources={CONFIRMATION_SOURCES}
            value={source}
            onChange={setSource}
            errors={shown}
            assetAccountId={asset.assetAccount.id}
            isConfirmation
          />
          {isOpening && isDepreciated && (
            <Field
              label={t('assetAcquisition.openingAccumulated')}
              required
              error={shown.accumulated}
              hint={posted > 0 ? t('confirmLegacyDialog.accumulatedHintPosted', { amount: formatRupiah(posted) }) : t('assetAcquisition.openingAccumulatedHint')}
            >
              {(control) => <MoneyInput {...control} value={accumulated} onChange={setAccumulated} />}
            </Field>
          )}
        </fieldset>
        <ServerQuestionBox question={question} isConfirmation />

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={confirm.isPending}>
              {t('confirmLegacyDialog.cancel')}
            </Button>
          </DialogClose>
          <Button onClick={submit} loading={confirm.isPending} disabled={!question.answered}>
            {t('confirmLegacyDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
