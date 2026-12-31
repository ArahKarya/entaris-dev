/** One decision about the rest of an overpayment (step 12 numbers 27 and 29): POST /payments/:id/rest-decisions. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import api from '@/lib/api';
import { todayLocal } from '@/lib/date';
import { formatDate, formatRupiah } from '@/lib/format';
import type { OpenInvoiceRow } from '@/lib/paymentAllocation';
import { cap } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { useCashAccounts } from '@/hooks/useCashAccounts';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { DateInput, Field } from '@/components/shared';
import { OptionPicker } from '@/components/purchase-cash/OptionPicker';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import {
  REST_DECISIONS, isRecordedAgain, needsBank, needsReason, restCauseKey, restDecisionBody, restFormErrors, restLimit,
  type OpenRest, type RestDecision, type RestForm, type RestFormError,
} from './overpayment';
import { refreshPayments } from './refreshPayments';

const REASON_MAX = 500;
const REFERENCE_MAX = 100;

type ApiError = { response?: { data?: { error?: string } } };

export function RestDecisionDialog({ row, onClose }: { row: OpenRest | null; onClose: () => void }) {
  return row && <DecisionForm key={row.payment.id} row={row} onClose={onClose} />;
}

function useOpenInvoices({ party, side }: OpenRest['payment'], enabled: boolean) {
  return useQuery({
    queryKey: ['payments', 'rest-targets', party.id, side],
    queryFn: async () => (await api.get<{ data: OpenInvoiceRow[] }>(`/parties/${party.id}/open-invoices`, { params: { side } })).data.data,
    enabled,
  });
}

function DecisionForm({ row, onClose }: { row: OpenRest; onClose: () => void }) {
  const { t } = useTranslation('paymentRest');
  const queryClient = useQueryClient();
  const { payment } = row;
  const usable = Number(row.available) > 0;
  const first: RestDecision = usable ? 'deposit' : 'leave';
  const [form, setForm] = useState<RestForm>({
    decision: first, amount: restLimit(row, first), targetInvoiceId: '', accountId: payment.account.id, bankMutationDate: '', bankReference: '', reason: '',
  });
  const [submitted, setSubmitted] = useState(false);
  const patch = (change: Partial<RestForm>) => setForm((f) => ({ ...f, ...change }));

  const targets = useOpenInvoices(payment, form.decision === 'move');
  const accounts = useCashAccounts(form.decision === 'refund');
  const whole = isRecordedAgain(form.decision, payment.period);
  const mayRecordAgain = cap('doc.cancel');

  // The dialog mounts per opening: a retry after a lost answer replays the decision instead of making a second one.
  const { key: idempotencyKey } = useIdempotencyKey();
  const save = useMutation({
    mutationFn: async () => (await api.post<{ resultPayment: { paymentNumber: string } | null }>(
      `/payments/${payment.id}/rest-decisions`, restDecisionBody(form), { idempotencyKey },
    )).data,
    onSuccess: ({ resultPayment }) => {
      toast.success(resultPayment ? t('toast.savedDocument', { number: resultPayment.paymentNumber }) : t('toast.saved'));
      refreshPayments(queryClient);
      onClose();
    },
    onError: (err: ApiError) => toast.error(err.response?.data?.error || t('toast.failed')),
  });

  const errors = restFormErrors(row, form);
  const errorOf = (field: RestFormError) => (submitted && errors.includes(field) ? t(`errors.${field}`) : undefined);
  const submit = () => {
    setSubmitted(true);
    if (errors.length === 0) save.mutate();
  };

  const choose = (decision: RestDecision) => patch({ decision, targetInvoiceId: '', amount: restLimit(row, decision) });
  const chooseTarget = (id: string) => {
    const open = Number(targets.data?.find((i) => i.id === id)?.outstanding ?? 0);
    patch({ targetInvoiceId: id, amount: Math.min(restLimit(row, 'move'), open) });
  };
  const hintOf = (decision: RestDecision): string => {
    if (decision === 'refund') return t(payment.side === 'sales' ? 'hints.refundSales' : 'hints.refundPurchase');
    if (decision !== 'correct') return t(`hints.${decision}`);
    if (row.correctBlocked === 'decided') return t('hints.correctDecided');
    if (row.correctBlocked === 'split') return t(payment.period === 'open' ? 'hints.correctSplitOpen' : 'hints.correctSplitClosed');
    if (payment.period !== 'open') return t('hints.correctClosed', { account: payment.account.name });
    return mayRecordAgain ? t('hints.correctOpen') : `${t('hints.correctOpen')} ${t('dialog.needsCancel')}`;
  };
  const isBlocked = (decision: RestDecision) =>
    decision !== 'leave' && (!usable || (decision === 'correct' && row.correctBlocked !== null) || (isRecordedAgain(decision, payment.period) && (!mayRecordAgain || row.available !== row.rest)));
  const cause = restCauseKey(row.cause);

  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('dialog.title', { number: payment.paymentNumber })}</DialogTitle>
          <DialogDescription>
            {t('dialog.description', { party: payment.party.name, date: formatDate(payment.date), total: formatRupiah(Number(payment.amount)), rest: formatRupiah(Number(row.rest)) })}
          </DialogDescription>
        </DialogHeader>
        <form id="rest-decision-form" noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          {cause && <p className="rounded-md border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">{t(`cause.${cause}`)}</p>}
          <fieldset className="space-y-2">
            <legend className="mb-1.5 text-sm font-medium text-foreground">{t('dialog.choose')}</legend>
            {REST_DECISIONS.map((decision) => (
              <DecisionOption
                key={decision} title={t(`decisions.${decision}`)} hint={hintOf(decision)}
                checked={form.decision === decision} disabled={isBlocked(decision)} onChoose={() => choose(decision)}
              />
            ))}
          </fieldset>

          {form.decision === 'move' && (
            <Field label={t('dialog.target')} required error={errorOf('target')}>
              {(control) => (targets.isError ? (
                <p role="alert" className="text-sm text-danger-text">
                  {t('dialog.targetsFailed')} <Button type="button" variant="link" size="sm" onClick={() => void targets.refetch()}>{t('dialog.retry')}</Button>
                </p>
              ) : (
                <OptionPicker
                  id={control.id} aria-label={t('dialog.target')} aria-invalid={control['aria-invalid']} value={form.targetInvoiceId} onChange={chooseTarget}
                  placeholder={t('dialog.targetPlaceholder')} emptyText={t('dialog.noTarget')} loading={targets.isLoading} searchable
                  options={(targets.data ?? []).map((i) => ({
                    value: i.id, label: i.invoiceNumber, hint: `${formatDate(i.date)}, ${t('dialog.targetOption', { amount: formatRupiah(Number(i.outstanding)) })}`,
                  }))}
                />
              ))}
            </Field>
          )}
          {form.decision === 'refund' && (
            <Field label={t('dialog.account')} required error={errorOf('account')}>
              {(control) => (
                <OptionPicker
                  id={control.id} aria-label={t('dialog.account')} aria-invalid={control['aria-invalid']} value={form.accountId} onChange={(accountId) => patch({ accountId })}
                  placeholder={t('dialog.accountPlaceholder')} loading={accounts.isLoading}
                  options={(accounts.data ?? []).map((a) => ({ value: a.id, label: `${a.accountNumber} · ${a.name}` }))}
                />
              )}
            </Field>
          )}
          <Field label={t('dialog.amount')} required error={errorOf('amount')}
            hint={whole ? t('dialog.amountWhole') : t('dialog.amountHint', { amount: formatRupiah(restLimit(row, form.decision)) })}>
            <NumberInput
              step="0.01" min={0} inputMode="decimal" className="text-right" disabled={whole} value={form.amount || ''}
              onChange={(e) => patch({ amount: Number(e.target.value) || 0 })}
            />
          </Field>
          {needsBank(form.decision) && (
            <div className="space-y-1.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={t('dialog.bankDate')} required error={errorOf('bankDate')}>
                  <DateInput value={form.bankMutationDate} onChange={(bankMutationDate) => patch({ bankMutationDate })} max={todayLocal()} />
                </Field>
                <Field label={t('dialog.bankReference')} required error={errorOf('bankReference')}>
                  <Input value={form.bankReference} maxLength={REFERENCE_MAX} onChange={(e) => patch({ bankReference: e.target.value })} />
                </Field>
              </div>
              <p className="text-xs text-muted-foreground">{t('dialog.bankHint')}</p>
            </div>
          )}
          <Field label={t(needsReason(form.decision) ? 'dialog.reason' : 'dialog.notes')} required={needsReason(form.decision)} error={errorOf('reason')}>
            <Textarea
              rows={2} maxLength={REASON_MAX} value={form.reason} placeholder={form.decision === 'leave' ? t('dialog.reasonPlaceholder') : undefined}
              onChange={(e) => patch({ reason: e.target.value })}
            />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>{t('dialog.cancel')}</Button>
          <Button type="submit" form="rest-decision-form" loading={save.isPending}>{t('dialog.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface DecisionOptionProps { title: string; hint: string; checked: boolean; disabled: boolean; onChoose: () => void }

function DecisionOption({ title, hint, checked, disabled, onChoose }: DecisionOptionProps) {
  return (
    <label
      className={cn(
        'grid grid-cols-[auto_1fr] items-start gap-x-2.5 rounded-md border bg-background px-3 py-2.5 transition-colors focus-within:ring-2 focus-within:ring-ring',
        checked ? 'border-primary' : 'border-border', disabled ? 'opacity-60' : 'cursor-pointer hover:bg-accent',
      )}
    >
      <input type="radio" name="rest-decision" aria-label={title} checked={checked} disabled={disabled} onChange={onChoose} className="row-span-2 mt-1 size-4 accent-primary" />
      <span className="text-sm font-medium text-foreground">{title}</span>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </label>
  );
}
