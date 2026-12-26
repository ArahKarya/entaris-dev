/**
 * "Bayar" dialog for an APPROVED payment request: pick the cash/bank account,
 * payment date and transfer reference; the journal preview shows exactly what
 * will be posted (DR expense per account — or DR Uang Muka Karyawan for cash
 * advance / travel, DR the payable for a reimbursement booked on approval — /
 * CR cash-bank; DR hutang usaha when it pays a purchase invoice) before confirming. A request that looks like an open purchase
 * invoice also needs a reason why it is another bill.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate, toNumber } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, Field, withValidDates } from '@/components/shared';
import { AccountPicker, type AccountOption } from '@/components/fixed-assets/AccountPicker';
import { JournalPreview, type JournalPreviewLine } from '@/components/fixed-assets/JournalPreview';
import { apiError } from '@/components/fixed-assets/errors';
import { DuplicateBillNotice } from './DuplicateBillNotice';
import { PR_ENDPOINT, duplicateBillAck, formatMoney, isAdvanceKind, type PaymentRequestDetail } from './payment-request';
import { storeAnswer } from './requestAnswer';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface PayDialogProps {
  request: PaymentRequestDetail | null;
  cashAccounts: AccountOption[];
  /** Mapped EMPLOYEE_ADVANCE account, when known (label only). */
  advanceAccountLabel: string;
  onClose: () => void;
  onPaid: () => void;
}

const today = () => new Date().toLocaleDateString('sv-SE');

export function PayDialog({ request, cashAccounts, advanceAccountLabel, onClose, onPaid }: PayDialogProps) {
  const { t } = useTranslation('finance');
  const open = request !== null;
  const [cashAccountId, setCashAccountId] = useState('');
  const [paymentDate, setPaymentDate] = useState(today);
  const [reference, setReference] = useState('');
  const [duplicateReason, setDuplicateReason] = useState('');
  const [error, setError] = useState('');
  const qc = useQueryClient();
  const duplicateBills = request?.duplicateBills ?? [];

  const cash = cashAccounts.find((a) => a.id === cashAccountId);
  const total = toNumber(request?.totalAmount) ?? 0;

  const preview = useMemo<JournalPreviewLine[]>(() => {
    if (!request) return [];
    const debits: JournalPreviewLine[] = [];
    if (request.purchaseInvoice) {
      debits.push({ side: 'DR', account: t('payDialog.payable', { number: request.purchaseInvoice.invoiceNumber }), amount: formatMoney(total) });
    } else if (request.accrual) {
      const { accountNumber, name } = request.accrual.account;
      debits.push({ side: 'DR', account: `${accountNumber} · ${name}`, amount: formatMoney(total) });
    } else if (isAdvanceKind(request.type.kind)) {
      debits.push({ side: 'DR', account: advanceAccountLabel, amount: formatMoney(total) });
    } else {
      const byAccount = new Map<string, { label: string; amount: number }>();
      for (const l of request.lines) {
        const key = l.expenseAccount?.id ?? 'missing';
        const label = l.expenseAccount ? `${l.expenseAccount.accountNumber} · ${l.expenseAccount.name}` : t('payDialog.missingExpenseAccount');
        const cur = byAccount.get(key) ?? { label, amount: 0 };
        byAccount.set(key, { label, amount: cur.amount + (toNumber(l.amount) ?? 0) });
      }
      for (const v of byAccount.values()) debits.push({ side: 'DR', account: v.label, amount: formatMoney(v.amount) });
    }
    return [
      ...debits,
      { side: 'CR', account: cash ? `${cash.accountNumber} · ${cash.name}` : t('payDialog.cashAccountPlaceholder'), amount: formatMoney(total) },
    ];
  }, [request, cash, total, advanceAccountLabel, t]);

  const { key: idempotencyKey } = useIdempotencyKey(request?.id ?? null);
  const questions = useSaveQuestions();
  const pay = useMutation({
    mutationFn: () => api.post(`${PR_ENDPOINT}/${request!.id}/pay`, {
      cashAccountId, paymentDate, reference: reference.trim() || null, ...duplicateBillAck(duplicateBills, duplicateReason.trim()),
    }, { idempotencyKey }),
    onSuccess: async (res) => {
      toast.success(t('payDialog.paid'));
      await storeAnswer(qc, request!.id, res.data);
      onPaid();
    },
    onError: (e) => {
      setError(apiError(e, t('payDialog.payFailed')));
      // An invoice posted since this page loaded shows up in the list to confirm.
      qc.invalidateQueries({ queryKey: ['payment-requests', 'detail', request?.id] });
    },
  });

  const submit = () => {
    setError('');
    if (!cashAccountId) return setError(t('payDialog.errors.cashAccount'));
    if (!paymentDate) return setError(t('payDialog.errors.date'));
    if (duplicateBills.length > 0 && duplicateReason.trim().length < 3) return setError(t('duplicateBills.reasonRequired'));
    questions.ask(unusualDates([{ label: t('payDialog.date'), value: paymentDate, kind: 'event' }]), () => pay.mutate());
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !pay.isPending && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('payDialog.title', { number: request?.number ?? '' })}</DialogTitle>
          <DialogDescription>
            {request?.payeeName}
            {request?.bankAccountNo ? ` · ${request.bankName ?? ''} ${request.bankAccountNo}` : ''}
            {request?.bankAccountHolder ? ` · ${t('paymentRequestDetail.people.accountHolder', { name: request.bankAccountHolder })}` : ''} · {formatMoney(total)}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <AccountPicker label={t('payDialog.cashAccount')} required value={cashAccountId} onChange={setCashAccountId} accounts={cashAccounts} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t('payDialog.date')}
              required
              hint={request?.accrual ? t('payDialog.payFrom', { date: formatDate(request.accrual.payFrom) }) : undefined}
            >
              {(control) => <DateInput id={control.id} value={paymentDate} onChange={setPaymentDate} />}
            </Field>
            <Field label={t('payDialog.reference')} hint={t('payDialog.referenceHint')}>
              <Input maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />
            </Field>
          </div>
          {duplicateBills.length > 0 && (
            <>
              <DuplicateBillNotice bills={duplicateBills} />
              <Field label={t('duplicateBills.reason')} required>
                <Textarea rows={2} maxLength={1000} value={duplicateReason} onChange={(e) => setDuplicateReason(e.target.value)} />
              </Field>
            </>
          )}
          <JournalPreview lines={preview} note={t('payDialog.closedYearNote')} />
          {error && (
            <p role="alert" className="flex items-start gap-2 text-sm text-danger">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={pay.isPending}>
              {t('payDialog.cancel')}
            </Button>
          </DialogClose>
          <Button onClick={withValidDates(submit)} loading={pay.isPending}>
            {t('payDialog.submit')}
          </Button>
        </DialogFooter>
        {questions.dialog}
      </DialogContent>
    </Dialog>
  );
}
