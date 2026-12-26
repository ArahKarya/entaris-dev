/**
 * Advance / travel settlement (/payment-requests/:id/settlement). Save writes the lines, uploads
 * picked receipts, then submits for "Ajukan". TRAVEL starts from the planned lines (editable).
 */
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Save, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate, toNumber } from '@/lib/format';
import { useUnsavedChanges } from '@/lib/unsavedChanges';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, Field, LoadingState, PageHeader, withValidDates } from '@/components/shared';
import { apiError } from '@/components/fixed-assets/errors';
import { AttachmentPicker } from '@/components/payment-requests/AttachmentPicker';
import { LinesEditor } from '@/components/payment-requests/LinesEditor';
import { PlanVsActual } from '@/components/payment-requests/PlanVsActual';
import { RequestLoadError } from '@/components/payment-requests/RequestLoadError';
import { storeAnswer } from '@/components/payment-requests/requestAnswer';
import { TravelLinesEditor } from '@/components/payment-requests/TravelLinesEditor';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { expenseDates, linesTotal, missingDateRow, newLine, type DraftLine } from '@/components/payment-requests/lines';
import { PR_ENDPOINT, formatMoney, tripDays, type PaymentRequestDetail } from '@/components/payment-requests/payment-request';

const isoDay = (d: string | null | undefined) => (d ? String(d).slice(0, 10) : '');

function initialLines(pr: PaymentRequestDetail): DraftLine[] {
  if (pr.settlementLines.length > 0) {
    return pr.settlementLines.map((l) =>
      newLine({
        description: l.description,
        amount: Number(l.amount),
        expenseDate: isoDay(l.expenseDate),
        expenseAccountId: l.expenseAccountId,
        category: l.category,
        plannedLineId: l.plannedLineId,
      }),
    );
  }
  if (pr.type.kind === 'TRAVEL') {
    // Start from the plan: the requester edits amounts to what was really spent.
    return pr.lines.map((l) =>
      newLine({
        description: l.description,
        amount: Number(l.amount),
        expenseDate: isoDay(l.expenseDate),
        expenseAccountId: l.expenseAccountId,
        category: l.category,
        quantity: l.quantity === null ? null : Number(l.quantity),
        unitAmount: l.unitAmount === null ? null : Number(l.unitAmount),
        plannedLineId: l.id,
      }),
    );
  }
  return [newLine()];
}

export const PaymentRequestSettlementPage = () => {
  const { t } = useTranslation('finance');
  const { id } = useParams<{ id: string }>();
  const detailQuery = useQuery({
    queryKey: ['payment-requests', 'detail', id],
    queryFn: async () => (await api.get<PaymentRequestDetail>(`${PR_ENDPOINT}/${id}`)).data,
    enabled: !!id,
  });
  if (detailQuery.isLoading) return <LoadingState label={t('paymentRequestSettlement.loading')} />;
  if (!detailQuery.data) return <RequestLoadError error={detailQuery.error} onRetry={() => void detailQuery.refetch()} />;
  return <SettlementBody key={id} pr={detailQuery.data} />;
};

function SettlementBody({ pr }: { pr: PaymentRequestDetail }) {
  const { t } = useTranslation('finance');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [lines, setLines] = useState<DraftLine[]>(() => initialLines(pr));
  const [note, setNote] = useState(pr.settlementNote ?? '');
  const [deadline, setDeadline] = useState(isoDay(pr.settlementDeadline));
  const [pending, setPending] = useState<File[]>([]);
  const [error, setError] = useState('');
  const [linesError, setLinesError] = useState('');
  const [showMissingDates, setShowMissingDates] = useState(false);

  const typed = JSON.stringify([lines, note, deadline]);
  const [initial] = useState(typed);
  useUnsavedChanges(typed !== initial || pending.length > 0);

  const isTravel = pr.type.kind === 'TRAVEL';
  const advance = toNumber(pr.totalAmount) ?? 0;
  const realized = linesTotal(lines);
  const diff = Math.round((realized - advance) * 100) / 100;
  const days = tripDays(pr.travelStartDate, pr.travelEndDate);
  const saved = pr.attachments.filter((a) => a.scope === 'SETTLEMENT');
  const detailUrl = `${PR_ENDPOINT}/${pr.id}`;

  const removeAttachment = useMutation({
    mutationFn: (attId: string) => api.delete(`${detailUrl}/attachments/${attId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['payment-requests', 'detail', pr.id] }),
    onError: (e) => toast.error(apiError(e, t('paymentRequestSettlement.toast.deleteAttachmentFailed'))),
  });

  const save = useMutation({
    mutationFn: async (submit: boolean) => {
      await api.put(`${detailUrl}/settlement`, {
        note: note.trim() || null,
        deadline: deadline || null,
        lines: lines
          .filter((l) => l.description.trim() && l.amount)
          .map((l) => ({
            description: l.description.trim(),
            amount: l.amount as number,
            expenseDate: l.expenseDate || null,
            category: isTravel ? l.category ?? 'OTHER' : null,
            plannedLineId: l.plannedLineId,
            expenseAccountId: l.expenseAccountId,
          })),
      });
      if (pending.length) {
        const fd = new FormData();
        pending.forEach((f) => fd.append('files', f));
        await api.post(`${detailUrl}/attachments?scope=settlement`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
        setPending([]);
      }
      const sent = submit ? await api.post<PaymentRequestDetail>(`${detailUrl}/settlement/submit`) : null;
      return { submit, answer: sent?.data };
    },
    onSuccess: async ({ submit, answer }) => {
      toast.success(submit ? t('paymentRequestSettlement.toast.submitted') : t('paymentRequestSettlement.toast.draftSaved'));
      await storeAnswer(qc, pr.id, answer);
      qc.invalidateQueries({ queryKey: ['payment-requests'] });
      navigate(detailUrl);
    },
    onError: (e) => {
      setError(apiError(e, t('paymentRequestSettlement.toast.saveFailed')));
      qc.invalidateQueries({ queryKey: ['payment-requests'] });
    },
  });

  const questions = useSaveQuestions();
  const onSave = (submit: boolean) => {
    setError('');
    const filled = lines.filter((l) => l.description.trim() || l.amount);
    let message = '';
    if (filled.some((l) => !l.description.trim() || !l.amount || l.amount <= 0)) message = t('paymentRequestSettlement.errors.lineIncomplete');
    else if (submit && filled.length === 0) message = t('paymentRequestSettlement.errors.noLines');
    // Each expense is booked in the month it was made.
    const undated = submit ? missingDateRow(lines) : null;
    setShowMissingDates(undated !== null);
    if (!message && undated !== null) message = t('paymentRequestSettlement.errors.expenseDate', { n: undated });
    setLinesError(message);
    if (message) return;
    const dates = submit ? expenseDates(lines, (n) => t('linesEditor.rowDate', { n })) : [];
    questions.ask(unusualDates(dates), () => save.mutate(submit));
  };

  if (!pr.actions.settlement.edit) {
    return (
      <div className="space-y-4">
        <PageHeader title={t('paymentRequestSettlement.title')} description={pr.number} />
        <p className="text-sm text-muted-foreground">
          {t('paymentRequestSettlement.notEditable')}
        </p>
        <Button variant="outline" onClick={() => navigate(detailUrl)}>{t('paymentRequestSettlement.backToDetail')}</Button>
      </div>
    );
  }

  const diffMessage =
    diff === 0
      ? t('paymentRequestSettlement.diffMessage.exact')
      : diff < 0
        ? t('paymentRequestSettlement.diffMessage.return', { amount: formatMoney(-diff) })
        : t('paymentRequestSettlement.diffMessage.reimburse', { amount: formatMoney(diff) });

  return (
    <form
      className="space-y-5 pb-24"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        onSave(true);
      }}
    >
      <PageHeader
        title={t('paymentRequestSettlement.titleWithNumber', { number: pr.number })}
        description={`${pr.type.name} · ${pr.purpose}${pr.travelDestination ? ` · ${pr.travelDestination}` : ''}`}
      />

      {pr.settlementStatus === 'REVISION' && pr.settlementLastNote && (
        <div role="status" className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <p>
            <span className="font-medium">{t('paymentRequestSettlement.revisionNote')}</span> {pr.settlementLastNote}
          </p>
        </div>
      )}

      <section aria-label={t('paymentRequestSettlement.summary.label')} className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <div className="rounded-lg border border-border bg-card p-4">
          <p className="text-xs text-muted-foreground">{t('paymentRequestSettlement.summary.advance')}</p>
          <p className="num mt-1 text-xl font-semibold text-foreground">{formatMoney(advance)}</p>
          <p className="text-xs text-muted-foreground">{t('paymentRequestSettlement.summary.paidOn', { date: pr.paymentDate ? formatDate(pr.paymentDate) : '—' })}</p>
        </div>
        <div className="rounded-lg border border-border bg-card p-4">
          <p className="text-xs text-muted-foreground">{t('paymentRequestSettlement.summary.realized')}</p>
          <p className="num mt-1 text-xl font-semibold text-foreground" aria-live="polite">{formatMoney(realized)}</p>
        </div>
        <div className="col-span-2 rounded-lg border border-border bg-card p-4 lg:col-span-1">
          <p className="text-xs text-muted-foreground">{diff < 0 ? t('paymentRequestSettlement.summary.return') : diff > 0 ? t('paymentRequestSettlement.summary.reimburse') : t('paymentRequestSettlement.summary.difference')}</p>
          <p className={`num mt-1 text-xl font-semibold ${diff > 0 ? 'text-danger' : 'text-foreground'}`}>{formatMoney(Math.abs(diff))}</p>
        </div>
      </section>
      <p role="status" className="rounded-lg bg-info/10 px-3 py-2 text-sm text-foreground">{diffMessage}</p>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>{t('paymentRequestSettlement.lines.title')}</CardTitle>
              <CardDescription>
                {isTravel ? t('paymentRequestSettlement.lines.travelHint') : t('paymentRequestSettlement.lines.hint')} {t('paymentRequestSettlement.lines.dateRequired')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {isTravel ? (
                <TravelLinesEditor
                  lines={lines}
                  onChange={setLines}
                  error={linesError}
                  days={days}
                  amountLabel={t('paymentRequestSettlement.lines.actual')}
                  dateRequired
                  showMissingDates={showMissingDates}
                />
              ) : (
                <LinesEditor lines={lines} onChange={setLines} error={linesError} dateRequired showMissingDates={showMissingDates} />
              )}
            </CardContent>
          </Card>

          {isTravel && (
            <Card>
              <CardHeader>
                <CardTitle>{t('paymentRequestSettlement.planVsActual')}</CardTitle>
              </CardHeader>
              <CardContent>
                <PlanVsActual planned={pr.lines.map((l) => ({ category: l.category, amount: Number(l.amount) }))} actual={lines} />
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>{t('paymentRequestSettlement.receipts.title')}</CardTitle>
              <CardDescription>{t('paymentRequestSettlement.receipts.hint')}</CardDescription>
            </CardHeader>
            <CardContent>
              <AttachmentPicker
                saved={saved}
                pending={pending}
                onPendingChange={setPending}
                onRemoveSaved={(attId) => removeAttachment.mutate(attId)}
                removingId={removeAttachment.isPending ? (removeAttachment.variables ?? null) : null}
              />
            </CardContent>
          </Card>
        </div>

        <Card className="h-fit">
          <CardHeader>
            <CardTitle>{t('paymentRequestSettlement.notes.title')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <Field label={t('paymentRequestSettlement.notes.note')} hint={t('paymentRequestSettlement.notes.optional')}>
              <Textarea rows={4} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            <Field label={t('paymentRequestSettlement.notes.deadline')} hint={t('paymentRequestSettlement.notes.deadlineHint')}>
              {(control) => <DateInput id={control.id} value={deadline} min={isoDay(pr.paymentDate) || undefined} onChange={setDeadline} />}
            </Field>
          </CardContent>
        </Card>
      </div>

      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm text-danger">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {error}
        </p>
      )}

      <div className="sticky bottom-0 z-10 -mx-3 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background/95 px-3 py-3 backdrop-blur sm:mx-0 sm:rounded-lg sm:border">
        <p className="mr-auto text-sm text-muted-foreground">
          {t('paymentRequestSettlement.footer.actual')} <span className="num ml-1 font-semibold text-foreground">{formatMoney(realized)}</span>
        </p>
        <Button type="button" variant="outline" onClick={() => navigate(detailUrl)}>
          {t('paymentRequestSettlement.footer.cancel')}
        </Button>
        <Button type="button" variant="secondary" data-saves onClick={withValidDates(() => onSave(false))} loading={save.isPending && save.variables === false}>
          <Save aria-hidden />
          {t('paymentRequestSettlement.footer.saveDraft')}
        </Button>
        <Button type="submit" loading={save.isPending && save.variables === true}>
          <Send aria-hidden />
          {t('paymentRequestSettlement.footer.submit')}
        </Button>
      </div>
      {questions.dialog}
    </form>
  );
}
