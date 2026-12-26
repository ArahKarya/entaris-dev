/**
 * Retur Pembelian form (E5-R15): goods go back to the Supplier from one source, a purchase invoice
 * or an STT not billed yet (owner decision #18). Lines, limits and payable values come from GET
 * /purchase/returns/eligible/:sourceId; the server checks them again under lock and posts at the
 * item's average, so the summary here is an estimate. Roles without approval.bypass get 202 (queued).
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { formatDate, formatNumber, formatRupiah } from '@/lib/format';
import { todayLocal } from '@/lib/date';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, DocumentPicker, Field, withValidDates } from '@/components/shared';
import { FooterButton, FormDialogBody, FormDialogFooter, FormDialogHeader, TableRegion } from '@/components/sales-a/overlay-parts';
import { formDialogClass, numberInputClass } from '@/components/sales-a/overlay-classes';
import {
  blockedHint,
  buildReturnBody,
  isBeforeSource,
  isOverRemaining,
  lineKey,
  returnSummary,
  typedQty,
  type EligibleReturnLine,
  type ReturnResubmitDraft,
  type EligibleReturnSource,
  type ReturnSourceKind,
} from '@/components/purchase/purchase-return-lines';
import { DOCUMENT_PICKER_LIMIT, useDocumentPicker } from '@/hooks/useDocumentPicker';
import { returnSourceLabel, type ReturnSource } from '@/lib/returnSource';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

export interface PurchaseReturnPrefill {
  kind: ReturnSourceKind;
  sourceId: string;
  /** Resubmit mode: the queued request sent back for revision, reopened with its payload. */
  resubmit?: { requestId: string; draft: ReturnResubmitDraft } | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Opened from an invoice or an STT: the source is fixed. */
  prefill?: PurchaseReturnPrefill | null;
}

const errorText = (err: unknown, fallback: string): string => {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  if (typeof data?.error === 'string') return data.error;
  return err instanceof Error && err.message ? err.message : fallback;
};

const qtyText = (n: number) => formatNumber(n, { maxDecimals: 3 });

const fetchSources = async (kind: ReturnSourceKind, search: string) =>
  (await api.get('/purchase/returns/sources', { params: { kind, search: search || undefined, limit: DOCUMENT_PICKER_LIMIT } })).data;

export default function PurchaseReturnModal({ open, onClose, prefill }: Props) {
  const { t } = useTranslation('purchasing');
  const queryClient = useQueryClient();
  const questions = useSaveQuestions();
  const [kind, setKind] = useState<ReturnSourceKind>('invoice');
  const [sourceId, setSourceId] = useState('');
  const [date, setDate] = useState(todayLocal());
  const [reason, setReason] = useState('');
  const [qty, setQty] = useState<Record<string, string>>({});

  // Reset the form each time it opens (or its source changes while open), during render rather than
  // in an effect so the first paint already shows the new source.
  const resubmit = prefill?.resubmit ?? null;
  const openKey = open ? `${prefill?.kind ?? ''}:${prefill?.sourceId ?? ''}:${resubmit?.requestId ?? ''}` : null;
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  if (openKey !== openedFor) {
    setOpenedFor(openKey);
    if (openKey !== null) {
      setKind(prefill?.kind ?? 'invoice');
      setSourceId(prefill?.sourceId ?? '');
      setDate(resubmit?.draft.date || todayLocal());
      setReason(resubmit?.draft.reason ?? '');
      setQty(resubmit?.draft.qty ?? {});
    }
  }

  const sourcePicker = useDocumentPicker<ReturnSource>({
    queryKey: ['purchase-return-sources', kind],
    fetchPage: (search) => fetchSources(kind, search),
    selectedId: sourceId,
    enabled: open && !prefill,
  });

  const { data: eligible, isLoading, error: eligibleError } = useQuery({
    queryKey: ['purchase-return-eligible', sourceId],
    queryFn: async () => (await api.get<EligibleReturnSource>(`/purchase/returns/eligible/${sourceId}`)).data,
    enabled: open && !!sourceId,
  });

  const summary = useMemo(() => returnSummary(eligible, qty), [eligible, qty]);
  const lines = eligible?.lines ?? [];
  const hasQty = lines.some((l) => typedQty(qty, lineKey(l)) > 0);
  const overLimit = lines.some((l) => isOverRemaining(l, typedQty(qty, lineKey(l))));
  const earliest = eligible?.source.earliestReturnDate;
  const dateTooEarly = isBeforeSource(date, earliest);
  const sourceBlocked = blockedHint(eligible?.source.blockedCode);

  const { key: idempotencyKey } = useIdempotencyKey(open);
  const mutation = useMutation({
    mutationFn: async () => {
      if (!eligible) throw new Error(t('purchaseReturnForm.errors.noSource'));
      const body = buildReturnBody(eligible, qty, { date, reason });
      if (body.items.length === 0) throw new Error(t('purchaseReturnForm.errors.noLines'));
      if (resubmit) {
        const payload = resubmit.draft.notes ? { ...body, notes: resubmit.draft.notes } : body;
        await api.put(`/approvals/requests/${resubmit.requestId}/resubmit`, { payload });
        return { resubmitted: true };
      }
      return (await api.post('/purchase/returns', body, { idempotencyKey })).data as { pendingApproval?: boolean; resubmitted?: boolean };
    },
    onSuccess: (res) => {
      for (const key of ['purchase-return-sources', 'approval-requests', 'purchase-returns', 'purchase-invoices', 'goods-receipts', 'goods-receipt-detail', 'purchase-return-eligible', 'vendor-deposits', 'inventory-items', 'stock-movements']) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      toast.success(t(`purchaseReturnForm.toast.${res?.resubmitted ? 'resubmitted' : res?.pendingApproval ? 'pendingApproval' : 'created'}`));
      onClose();
    },
    onError: (err: unknown) => toast.error(errorText(err, t('purchaseReturnForm.toast.createFailed'))),
  });

  const changeKind = (next: ReturnSourceKind) => {
    setKind(next);
    setSourceId('');
    setQty({});
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !mutation.isPending && onClose()}>
      <DialogContent className={`${formDialogClass} sm:max-w-5xl`}>
        <FormDialogHeader>
          <DialogTitle>{t('purchaseReturnForm.title')}</DialogTitle>
          <DialogDescription>{t('purchaseReturnForm.description')}</DialogDescription>
        </FormDialogHeader>

        <FormDialogBody>
          {!prefill && (
            <div role="radiogroup" aria-label={t('purchaseReturnForm.fields.sourceKind')} className="grid grid-cols-2 gap-2 sm:max-w-md">
              {(['invoice', 'receipt'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={kind === k}
                  onClick={() => changeKind(k)}
                  className={cn(
                    'min-h-11 rounded-lg border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    kind === k ? 'border-primary bg-primary-subtle font-medium text-foreground' : 'border-border hover:bg-accent',
                  )}
                >
                  {t(`purchaseReturnForm.kind.${k}`)}
                </button>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t(`purchaseReturnForm.fields.${kind}`)} required>
              {() => prefill ? (
                <p className="min-h-9 py-2 font-mono text-sm font-medium text-foreground">{eligible?.source.number ?? '…'}</p>
              ) : (
                <DocumentPicker
                  key={kind}
                  aria-label={t(`purchaseReturnForm.fields.${kind}`)}
                  placeholder={t(`purchaseReturnForm.fields.${kind}Placeholder`)}
                  noneText={t(`purchaseReturnForm.fields.${kind}None`)}
                  picker={sourcePicker}
                  value={sourceId}
                  onChange={(v) => { setSourceId(v); setQty({}); }}
                  labelOf={returnSourceLabel}
                />
              )}
            </Field>
            <Field
              label={t('purchaseReturnForm.fields.date')}
              required
              hint={earliest ? t('purchaseReturnForm.fields.dateHint', { date: formatDate(earliest) }) : undefined}
              error={dateTooEarly ? t('purchaseReturnForm.errors.beforeSource', { date: formatDate(earliest!) }) : undefined}
            >
              {(control) => <DateInput id={control.id} value={date} onChange={setDate} min={earliest} />}
            </Field>
          </div>

          {eligibleError && <p role="alert" className="text-sm text-danger-text">{errorText(eligibleError, t('purchaseReturnForm.errors.loadFailed'))}</p>}

          {eligible && (
            <p className="text-sm text-muted-foreground">
              {t('purchaseReturnForm.supplier')} <span className="font-medium text-foreground">{eligible.source.supplier.name}</span>
              {eligible.source.kind === 'invoice' && (
                <>
                  {' · '}{t('purchaseReturnForm.outstanding')}{' '}
                  <span className="font-medium tabular-nums text-foreground">{formatRupiah(eligible.source.outstanding)}</span>
                </>
              )}
            </p>
          )}

          {sourceBlocked && (
            <p role="alert" className="rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2 text-sm text-warning-text">
              {t(`purchaseReturnForm.blocked.${sourceBlocked}`)}
            </p>
          )}

          {sourceId && (
            <TableRegion label={t('purchaseReturnForm.table.label')}>
              <table className="w-full sm:min-w-[720px] text-sm">
                <thead className="bg-muted/50 text-left">
                  <tr>
                    <th scope="col" className="px-3 py-2">{t('purchaseReturnForm.table.item')}</th>
                    <th scope="col" className="px-3 py-2 text-right max-sm:hidden">{t(`purchaseReturnForm.table.quantity.${kind}`)}</th>
                    <th scope="col" className="px-3 py-2 text-right max-sm:hidden">{t('purchaseReturnForm.table.remaining')}</th>
                    <th scope="col" className="px-3 py-2 text-right max-sm:hidden">{t('purchaseReturnForm.table.unitValue')}</th>
                    <th scope="col" className="px-3 py-2 text-right">{t('purchaseReturnForm.table.returnQty')}</th>
                  </tr>
                </thead>
                <tbody>
                  {isLoading && (
                    <tr><td colSpan={5} className="px-3 py-4 text-center text-muted-foreground">{t('purchaseReturnForm.loading')}</td></tr>
                  )}
                  {lines.map((ln) => (
                    <ReturnLineRow
                      key={lineKey(ln)}
                      line={ln}
                      value={qty[lineKey(ln)] ?? ''}
                      onChange={(v) => setQty((prev) => ({ ...prev, [lineKey(ln)]: v }))}
                    />
                  ))}
                </tbody>
              </table>
            </TableRegion>
          )}

          {sourceId && (
            <Field label={t('purchaseReturnForm.fields.reason')}>
              <Textarea rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('purchaseReturnForm.fields.reasonPlaceholder')} />
            </Field>
          )}

          {hasQty && eligible && (
            <div className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
              <div className="flex justify-between font-semibold"><span>{t('purchaseReturnForm.summary.total')}</span><span className="tabular-nums">{formatRupiah(summary.total)}</span></div>
              {eligible.source.kind === 'invoice' ? (
                <>
                  <div className="flex justify-between text-muted-foreground"><span>↳ {t('purchaseReturnForm.summary.apReduce')}</span><span className="tabular-nums">{formatRupiah(summary.apReduce)}</span></div>
                  {summary.credit > 0 && <div className="flex justify-between text-muted-foreground"><span>↳ {t('purchaseReturnForm.summary.credit')}</span><span className="tabular-nums">{formatRupiah(summary.credit)}</span></div>}
                </>
              ) : (
                <div className="flex justify-between text-muted-foreground"><span>↳ {t('purchaseReturnForm.summary.accrualReduce')}</span><span className="tabular-nums">{formatRupiah(summary.accrualReduce)}</span></div>
              )}
              <p className="pt-1 text-xs text-muted-foreground">{t('purchaseReturnForm.summary.note')}</p>
            </div>
          )}
        </FormDialogBody>

        <FormDialogFooter>
          <DialogClose asChild>
            <FooterButton variant="ghost" disabled={mutation.isPending}>{t('purchaseReturnForm.cancel')}</FooterButton>
          </DialogClose>
          <FooterButton
            onClick={withValidDates(() => questions.ask(unusualDates([{ label: t('purchaseReturnForm.fields.date'), value: date, kind: 'event' }]), () => mutation.mutate()))}
            loading={mutation.isPending}
            disabled={!hasQty || overLimit || dateTooEarly || !!sourceBlocked}
          >
            {mutation.isPending ? t('purchaseReturnForm.saving') : t('purchaseReturnForm.save')}
          </FooterButton>
        </FormDialogFooter>
        {questions.dialog}
      </DialogContent>
    </Dialog>
  );
}

interface ReturnLineRowProps {
  line: EligibleReturnLine;
  value: string;
  onChange: (value: string) => void;
}

function ReturnLineRow({ line: ln, value, onChange }: ReturnLineRowProps) {
  const { t } = useTranslation('purchasing');
  const invalid = isOverRemaining(ln, Number(value || 0));
  const hint = blockedHint(ln.blockedCode);
  const billedElsewhere = ln.billedQty > 0 && ln.invoices.length > 0;
  const errId = `pret-err-${lineKey(ln)}`;
  return (
    <tr className="border-t border-border align-top">
      <td className="px-3 py-2">
        <div className="font-medium">{ln.itemName}</div>
        <div className="text-xs text-muted-foreground">
          {[ln.sttNumber, ln.warehouseName].filter(Boolean).join(' · ') || '—'}
        </div>
        {/* Phone: under the item, so that the field to fill in stays next to it. */}
        <div className="text-xs tabular-nums text-muted-foreground sm:hidden">
          {t('purchaseReturnForm.table.remaining')} {qtyText(ln.remaining)} {ln.unit} · {t('purchaseReturnForm.table.unitValue')} {formatRupiah(ln.apUnitValue)}
        </div>
        {hint && <p className="mt-1 text-xs text-warning-text">{t(`purchaseReturnForm.blocked.${hint}`)}</p>}
        {billedElsewhere && (
          <p className="mt-1 text-xs text-muted-foreground">
            {t('purchaseReturnForm.table.billedVia', {
              qty: qtyText(ln.billedQty), unit: ln.unit, invoices: ln.invoices.map((i) => i.invoiceNumber).join(', '),
            })}
          </p>
        )}
      </td>
      <td className="px-3 py-2 text-right tabular-nums max-sm:hidden">{qtyText(ln.quantity)} {ln.unit}</td>
      <td className="px-3 py-2 text-right tabular-nums max-sm:hidden">{qtyText(ln.remaining)} {ln.unit}</td>
      <td className="px-3 py-2 text-right tabular-nums max-sm:hidden">{formatRupiah(ln.apUnitValue)}</td>
      <td className="px-3 py-2 text-right">
        <NumberInput
          min={0} max={ln.remaining} step="any" disabled={ln.remaining <= 0}
          aria-label={t('purchaseReturnForm.table.returnQtyFor', { name: ln.itemName })}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errId : undefined}
          className={`${numberInputClass} ml-auto w-28 ${invalid ? 'border-danger' : ''}`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        {invalid && (
          <p id={errId} role="alert" className="mt-1 text-xs font-medium text-danger-text">
            {t('purchaseReturnForm.table.max', { qty: qtyText(ln.remaining), unit: ln.unit })}
          </p>
        )}
      </td>
    </tr>
  );
}
