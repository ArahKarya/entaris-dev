/**
 * Disposes of a fixed asset (E8-R3): sold, scrapped or lost, with the proceeds without VAT and the account
 * that receives them. The journal, the depreciation posted with it and the months never charged come from
 * the server's preview; the disposal is only sent while that preview matches the form. Months never
 * charged are caught up first (journal.control) or accepted as part of the gain or loss.
 */
import { useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, History } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { todayLocal } from '@/lib/date';
import { formatRupiah } from '@/lib/format';
import { cap } from '@/lib/permissions';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, Field, withValidDates } from '@/components/shared';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import { useDebounce } from '@/hooks/useDebounce';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { AccountPicker } from './AccountPicker';
import { ComboField } from './ComboField';
import { DepreciationArrearsDialog } from './DepreciationArrearsDialog';
import { DisposalPreviewPanel, MonthAmounts } from './DisposalPreviewPanel';
import {
  DISPOSAL_HAS_ARREARS,
  DISPOSAL_KINDS,
  invalidateAssetPostings,
  isDisposalKind,
  type DisposalKind,
  type DisposalPreview,
} from './disposal';
import { apiError, apiErrorCode } from './errors';
import { FIXED_ASSET_ENDPOINT, type CoaOption, type FixedAssetRow } from './types';

const PREVIEW_DELAY_MS = 300;
const NOTES_MAX = 500;
const PROOF_MAX = 500;
/** GET /coa/flat?rule=...: the accounts the server accepts for the proceeds. */
const PROCEEDS_RULE = 'disposal_proceeds';

interface DisposeAssetDialogProps {
  asset: FixedAssetRow;
  onClose: () => void;
}

export function DisposeAssetDialog({ asset, onClose }: DisposeAssetDialogProps) {
  const { t } = useTranslation('finance');
  const { t: tTax } = useTranslation('assetTax');
  const qc = useQueryClient();
  const [disposalDate, setDisposalDate] = useState(() => todayLocal());
  const [kind, setKind] = useState<DisposalKind | ''>('');
  const [amount, setAmount] = useState<number | null>(null);
  const [accountId, setAccountId] = useState('');
  const [buyerId, setBuyerId] = useState('');
  const [notes, setNotes] = useState('');
  const [proof, setProof] = useState('');
  /** The months the user accepted as never charged; other months ask again. */
  const [acceptedMonths, setAcceptedMonths] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [arrearsOpen, setArrearsOpen] = useState(false);

  const hasProceeds = (amount ?? 0) > 0;
  const showBuyer = kind === 'SALE' || hasProceeds;
  const proceedsAccountId = hasProceeds && accountId ? accountId : null;

  const accountsQuery = useQuery({
    queryKey: ['coa-flat', PROCEEDS_RULE],
    queryFn: async () => {
      const { data } = await api.get<CoaOption[] | { data: CoaOption[] }>('/coa/flat', { params: { rule: PROCEEDS_RULE } });
      return (Array.isArray(data) ? data : data.data).filter((a) => !a.isGroup);
    },
  });
  const partyPicker = usePartyPicker({ selectedId: buyerId || null, enabled: showBuyer, activeOnly: true });

  const question = useMemo(
    () => ({ disposalDate, disposalAmount: amount ?? 0, ...(proceedsAccountId ? { proceedsAccountId } : {}) }),
    [disposalDate, amount, proceedsAccountId],
  );
  /** Why the server refused the disposal, and the question it refused: it says nothing about another one. */
  const [refusal, setRefusal] = useState<{ question: typeof question; message: string } | null>(null);
  const asked = useDebounce(question, PREVIEW_DELAY_MS);
  const previewQuery = useQuery({
    queryKey: ['fixed-asset-disposal-preview', asset.id, asked],
    queryFn: async () => (await api.get<DisposalPreview>(`${FIXED_ASSET_ENDPOINT}/${asset.id}/dispose/preview`, { params: asked })).data,
    enabled: !!asked.disposalDate,
    placeholderData: keepPreviousData,
    // Postings elsewhere change the answer, and a refusal is an answer too.
    staleTime: 0,
    retry: false,
  });
  const preview = disposalDate ? previewQuery.data : undefined;
  /** The preview on screen answers the form as it is now. */
  const upToDate = asked === question && previewQuery.isSuccess && !previewQuery.isPlaceholderData && !previewQuery.isFetching;

  const previewError = disposalDate && previewQuery.isError ? apiError(previewQuery.error, t('disposeAssetDialog.previewFailed')) : '';
  /** A preview refused now is newer than the refusal of an earlier submit. */
  const error = previewError || (refusal?.question === question ? refusal.message : '');

  const neverCharged = preview?.skippedItems ?? [];
  const neverChargedKey = neverCharged.map((m) => m.entryId).join(',');
  const acknowledged = neverChargedKey !== '' && acceptedMonths === neverChargedKey;

  const problems = {
    date: disposalDate ? undefined : t('disposeAssetDialog.errors.date'),
    kind: kind ? undefined : t('disposeAssetDialog.errors.kind'),
    amount: kind === 'SALE' && !hasProceeds ? t('disposeAssetDialog.errors.amount') : undefined,
    account: hasProceeds && !accountId ? t('disposeAssetDialog.errors.account') : undefined,
    notes: kind && kind !== 'SALE' && !notes.trim() ? t('disposeAssetDialog.errors.notes') : undefined,
    acknowledge: preview?.needsAcknowledge && !acknowledged ? t('disposeAssetDialog.errors.acknowledge') : undefined,
  };
  const shown: Partial<typeof problems> = submitted ? problems : {};

  const { key: idempotencyKey } = useIdempotencyKey(asset.id);
  const dispose = useMutation({
    mutationFn: async () =>
      (
        await api.post<{ entryNumber: string }>(
          `${FIXED_ASSET_ENDPOINT}/${asset.id}/dispose`,
          {
            disposalDate,
            kind,
            disposalAmount: amount ?? 0,
            proceedsAccountId,
            buyerPartyId: showBuyer && buyerId ? buyerId : null,
            notes: notes.trim() || null,
            disposalProof: proof.trim() || null,
            acknowledgeUnposted: acknowledged,
          },
          { idempotencyKey },
        )
      ).data,
    onSuccess: (d) => {
      toast.success(t('disposeAssetDialog.disposed', { journal: d.entryNumber }));
      invalidateAssetPostings(qc);
      onClose();
    },
    onError: (err) => {
      setRefusal({ question, message: apiError(err, t('disposeAssetDialog.failed')) });
      // Another posting or a closed year added months since the preview: show them.
      if (apiErrorCode(err) === DISPOSAL_HAS_ARREARS) void previewQuery.refetch();
    },
  });

  const submit = () => {
    setSubmitted(true);
    setRefusal(null);
    if (Object.values(problems).some(Boolean)) return;
    dispose.mutate();
  };

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && !dispose.isPending && onClose()}>
        <DialogContent size="lg" hideClose={dispose.isPending}>
          <DialogHeader>
            <DialogTitle>{t('disposeAssetDialog.title')}</DialogTitle>
            <DialogDescription>
              <span className="num font-mono">{asset.assetNumber}</span> · {asset.name}
            </DialogDescription>
          </DialogHeader>

          <fieldset disabled={dispose.isPending} className="grid min-w-0 gap-4 sm:grid-cols-2">
            <Field label={t('disposeAssetDialog.kind')} required error={shown.kind}>
              {(control) => (
                <Select value={kind} onValueChange={(v) => isDisposalKind(v) && setKind(v)}>
                  <SelectTrigger {...control}>
                    <SelectValue placeholder={t('disposeAssetDialog.kindPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {DISPOSAL_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {t(`disposeAssetDialog.kinds.${k}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('disposeAssetDialog.date')} required hint={t('disposeAssetDialog.dateHint')} error={disposalDate ? undefined : problems.date}>
              {(control) => <DateInput {...control} value={disposalDate} max={todayLocal()} onChange={setDisposalDate} />}
            </Field>
            <Field label={t('disposeAssetDialog.amount')} required={kind === 'SALE'} hint={t('disposeAssetDialog.amountHint')} error={shown.amount}>
              {(control) => <MoneyInput {...control} value={amount} onChange={setAmount} />}
            </Field>
            {hasProceeds && (
              <AccountPicker
                label={t('disposeAssetDialog.account')}
                required
                value={accountId}
                onChange={setAccountId}
                accounts={accountsQuery.data ?? []}
                loading={accountsQuery.isLoading}
                hint={t('disposeAssetDialog.accountHint')}
                error={shown.account ?? (accountsQuery.isError ? t('disposeAssetDialog.errors.accountsFailed') : undefined)}
              />
            )}
            {showBuyer && (
              <ComboField
                label={t('disposeAssetDialog.buyer')}
                value={buyerId}
                onChange={setBuyerId}
                placeholder={t('disposeAssetDialog.buyerPlaceholder')}
                hint={t('disposeAssetDialog.buyerHint')}
                {...partyPicker.pickerProps}
              />
            )}
            <Field className="sm:col-span-2" label={t('disposeAssetDialog.notes')} required={kind === 'SCRAP' || kind === 'LOST'} hint={t('disposeAssetDialog.notesHint')} error={shown.notes}>
              <Textarea rows={2} maxLength={NOTES_MAX} value={notes} onChange={(e) => setNotes(e.target.value)} />
            </Field>
            <Field className="sm:col-span-2" label={tTax('disposal.proof')} hint={tTax('disposal.proofHint')}>
              <Input maxLength={PROOF_MAX} value={proof} onChange={(e) => setProof(e.target.value)} />
            </Field>
          </fieldset>

          {preview ? (
            <DisposalPreviewPanel preview={preview} outdated={!upToDate} />
          ) : (
            previewQuery.isFetching && <Skeleton className="h-32 w-full" />
          )}

          {preview?.needsAcknowledge && (
            <section aria-label={t('disposeAssetDialog.arrears.title')} className="space-y-3 rounded-md border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
              <p className="font-medium">
                {t('disposeAssetDialog.arrears.summary', { count: neverCharged.length, amount: formatRupiah(preview.neverChargedAmount) })}
              </p>
              <MonthAmounts label={t('disposeAssetDialog.arrears.title')} months={neverCharged} />
              {cap('journal.control') ? (
                <Button type="button" variant="outline" size="sm" onClick={() => setArrearsOpen(true)} disabled={!upToDate || dispose.isPending}>
                  <History aria-hidden />
                  {t('fixedAssetDetailSheet.arrears.action')}
                </Button>
              ) : (
                <p>{t('disposeAssetDialog.arrears.needsRight')}</p>
              )}
              <label className="flex cursor-pointer items-start gap-2 font-medium">
                <Checkbox
                  className="mt-0.5"
                  checked={acknowledged}
                  aria-invalid={shown.acknowledge ? true : undefined}
                  onCheckedChange={(checked) => setAcceptedMonths(checked === true ? neverChargedKey : '')}
                  disabled={dispose.isPending}
                />
                <span>{t('disposeAssetDialog.arrears.acknowledge', { amount: formatRupiah(preview.neverChargedAmount) })}</span>
              </label>
              {shown.acknowledge && <p className="text-xs font-medium text-danger-text">{shown.acknowledge}</p>}
            </section>
          )}

          {error && (
            <p role="alert" className="flex items-start gap-2 text-sm text-danger-text">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {error}
            </p>
          )}

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={dispose.isPending}>
                {t('disposeAssetDialog.cancel')}
              </Button>
            </DialogClose>
            <Button variant="danger" data-saves onClick={withValidDates(submit)} loading={dispose.isPending} disabled={!upToDate}>
              {t('disposeAssetDialog.submit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {arrearsOpen && (
        <DepreciationArrearsDialog
          asset={asset}
          months={neverCharged}
          onClose={() => setArrearsOpen(false)}
          onPosted={() => {
            // The refusal was about the months just posted.
            setRefusal(null);
            void previewQuery.refetch();
          }}
        />
      )}
    </>
  );
}
