import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import api from '../lib/api';
import { TrendingDown, TrendingUp, CheckCircle2, Paperclip, Plus, Trash2, RotateCcw } from 'lucide-react';
import { formatRupiah, formatDate } from '@/lib/format';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { NumberInput } from '@/components/ui/number-input';
import { Field, DateInput, DocumentPicker } from '@/components/shared';
import { cn } from '@/lib/utils';
import { FormDialog } from './purchase-cash/FormDialog';
import { OptionPicker } from './purchase-cash/OptionPicker';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { sideOutstanding } from '@/lib/partySides';
import { ErrorAlert, Callout } from './purchase-cash/ErrorAlert';
import AttachmentUpload from './AttachmentUpload';
import AttachmentPreview from './AttachmentPreview';
import { todayLocal } from '@/lib/date';
import { refundErrorMessage } from '@/lib/refundErrors';
import { RefundLimit } from './payments/RefundLimit';
import { useDocumentPicker } from '@/hooks/useDocumentPicker';
import { fetchRefundSources, type RefundSource } from './payments/refundSources';
import { useRefundable } from '@/hooks/useRefundable';
import { canRefundDepositCash } from './deposit-settle/access';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { useRowKeys } from '@/hooks/useRowKeys';
import {
  fifoAllocations, invalidAllocationIds, summarizeAllocation, ALLOCATION_TOLERANCE,
  type AllocationLines, type OpenInvoiceRow,
} from '@/lib/paymentAllocation';
import { depositRefundBody, paymentBody, type PaymentFormType as PaymentType } from '@/lib/paymentBody';
import { AllocationPicker } from './payments/AllocationPicker';
import { OverpaymentChoice } from './payments/OverpaymentChoice';
import { spreadExcess } from './payments/overpayment';

// Allocation errors that mean the open Invoice list the form showed is out of date.
const STALE_ALLOCATION_CODES = new Set([
  'PAYMENT_ALLOCATION_INVOICE_NOT_FOUND',
  'PAYMENT_ALLOCATION_INVOICE_NOT_OPEN',
  'PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING',
  'PAYMENT_ALLOCATION_AFTER_PAYMENT',
]);

interface PaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultType?: PaymentType;
  /** Opened from this unpaid Invoice: its party, what is left of it, and the money allocated to it. */
  forInvoice?: { id: string; partyId: string; outstanding: number } | null;
}

const PaymentModal: React.FC<PaymentModalProps> = ({ isOpen, onClose, defaultType = 'Receive', forInvoice = null }) => {
  const { t } = useTranslation('finance');
  const today = todayLocal();

  const [paymentType, setPaymentType] = useState<PaymentType>(defaultType);
  const [date, setDate] = useState(today);
  const [partyId, setPartyId] = useState('');
  const [amount, setAmount] = useState<number | ''>('');
  const [accountId, setAccountId] = useState('');
  const [splitMode, setSplitMode] = useState(false);
  const [splits, setSplits] = useState<Array<{ accountId: string; amount: number | ''; notes: string }>>([
    { accountId: '', amount: '', notes: '' },
  ]);
  const splitKeys = useRowKeys(splits.length);
  const [referenceNo, setReferenceNo] = useState('');
  const [notes, setNotes] = useState('');
  const [refundSourcePaymentId, setRefundSourcePaymentId] = useState<string>('');
  const [error, setError] = useState('');
  const [savedId, setSavedId] = useState<string | null>(null);
  // Receive / Pay allocation (PR-8.P7): null = follow the proposal; set once the user edits.
  const [manualLines, setManualLines] = useState<AllocationLines | null>(null);
  // The proposal goes to the Invoice the form was opened from, else oldest first.
  const [ownInvoice, setOwnInvoice] = useState<{ id: string; outstanding: number } | null>(null);
  /** The amount was empty when Invoices were ticked: it follows their total until it is typed. */
  const [amountFromLines, setAmountFromLines] = useState(false);
  // Shown after a PAYMENT_OVERPAYMENT refusal even when the form's own estimate saw no excess.
  const [serverOverpayment, setServerOverpayment] = useState(false);
  const [savedDeposit, setSavedDeposit] = useState<{ paymentNumber: string; amount: number } | null>(null);

  const queryClient = useQueryClient();
  const questions = useSaveQuestions();
  const amountRef = useRef<HTMLInputElement>(null);

  // Reset form when opened
  useEffect(() => {
    if (isOpen) {
      setPaymentType(defaultType);
      setDate(todayLocal());
      setPartyId(forInvoice?.partyId ?? '');
      setAmount(forInvoice?.outstanding ?? '');
      setAccountId('');
      setSplitMode(false);
      setSplits([{ accountId: '', amount: '', notes: '' }]);
      setReferenceNo('');
      setNotes('');
      setRefundSourcePaymentId('');
      setError('');
      setSavedId(null);
      setManualLines(null);
      setOwnInvoice(forInvoice ? { id: forInvoice.id, outstanding: forInvoice.outstanding } : null);
      setAmountFromLines(false);
      setServerOverpayment(false);
      setSavedDeposit(null);
    }
    // The Invoice as it was when the form opened: a refetch must not undo what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, defaultType, forInvoice?.id]);

  const changeAmount = (value: number | '') => {
    setAmount(value);
    setAmountFromLines(false);
  };
  const changeLines = (lines: AllocationLines) => {
    setManualLines(lines);
    setError('');
    if (amount !== '' && !amountFromLines) return;
    const { allocated } = summarizeAllocation({ amount: 0, lines, openingOutstanding: 0 });
    setAmount(allocated || '');
    setAmountFromLines(true);
  };

  // A new party or payment type starts again from the proposal.
  const resetAllocation = () => {
    setManualLines(null);
    setOwnInvoice(null);
    if (amountFromLines) changeAmount('');
    setServerOverpayment(false);
  };
  const choosePartyId = (id: string) => {
    setPartyId(id);
    setRefundSourcePaymentId('');
    resetAllocation();
  };

  const isReceiveFlow = paymentType === 'Receive' || paymentType === 'CustomerRefund';
  const isRefund = paymentType === 'VendorRefund' || paymentType === 'CustomerRefund';
  const isAllocationFlow = paymentType === 'Receive' || paymentType === 'Pay';

  // Parties — filter by type based on payment direction
  const partyType = isReceiveFlow ? 'Customer' : 'Supplier';
  const partyPicker = usePartyPicker({ type: partyType, selectedId: partyId || null, enabled: isOpen });

  // Cash/Bank accounts: only accounts mapped to Kas & Bank in System Accounts (matched by id on the
  // server, never by number prefix). Also tells which split rows are cash.
  const { data: cashAccounts } = useQuery({
    queryKey: ['coa-flat', 'payment_account'],
    queryFn: async () => {
      const res = await api.get('/coa/flat', { params: { rule: 'payment_account' } });
      const all: any[] = res.data.data ?? res.data;
      return all.filter((a: any) => !a.isGroup);
    },
    enabled: isOpen,
  });

  // Split row accounts: only what the server accepts on a split (cash accounts mapped in System
  // Accounts, active detail expense/revenue). Every Receive split is a debit, so a Receive also
  // offers the withheld tax account 1.5.4 (PPh 23 the Customer withholds).
  const splitRule = paymentType === 'Receive' ? 'payment_split_receive' : 'payment_split';
  const { data: allAccounts } = useQuery({
    queryKey: ['coa-flat', splitRule],
    queryFn: async () => {
      const res = await api.get('/coa/flat', { params: { rule: splitRule } });
      const all: any[] = res.data.data ?? res.data;
      return all.filter((a: any) => !a.isGroup && a.isActive !== false);
    },
    enabled: isOpen && splitMode,
  });

  // Refund sources: direct payments (refunded via /payments) and deposits (refunded
  // via the deposit refund endpoint). `kind` routes the submit; balance caps the amount.
  // A deposit refund is a Payment that needs deposit.refund too, so deposits are listed only with it.
  const depositSources = canRefundDepositCash();
  const sourcePicker = useDocumentPicker<RefundSource>({
    queryKey: ['payments-source-for-refund', partyId, paymentType, depositSources],
    fetchPage: (search) => fetchRefundSources({ vendor: paymentType === 'VendorRefund', partyId, deposits: depositSources, search }),
    selectedId: refundSourcePaymentId,
    enabled: isOpen && isRefund && !!partyId,
  });
  const selectedSource = sourcePicker.selected;
  const isDepositRefund = selectedSource?.kind === 'deposit';
  // A refund of a Receive / Pay gives back at most what its source still holds (PR-8.P5b).
  const refundable = useRefundable(refundSourcePaymentId, isOpen && isRefund && selectedSource?.kind === 'direct');

  // Open invoices for selected party: the allocation picker of a Receive / Pay, a list for a refund.
  // Every open invoice of the side, without the invoice list's page limit, so the balance without an
  // invoice is right.
  const {
    data: openInvoices,
    refetch: refetchOpenInvoices,
    isError: openInvoicesFailed,
    isFetching: openInvoicesFetching,
  } = useQuery({
    queryKey: ['open-invoices', partyId, paymentType],
    queryFn: async () => {
      const res = await api.get(`/parties/${partyId}/open-invoices`, {
        params: { side: isReceiveFlow ? 'sales' : 'purchase' },
      });
      return res.data.data as OpenInvoiceRow[];
    },
    enabled: isOpen && !!partyId,
  });

  const totalInvoiceOutstanding = openInvoices?.reduce((s, inv) => s + Number(inv.outstanding), 0) ?? 0;
  // Party-level outstanding on the side this payment settles (includes opening balances without
  // invoices); a Both party's receivable and payable stay apart.
  const selectedParty = partyPicker.selectedParty;
  const partyOutstanding = sideOutstanding(selectedParty, isReceiveFlow ? 'receivable' : 'payable');
  const nonInvoiceOutstanding = Math.max(0, partyOutstanding - totalInvoiceOutstanding);

  // One key per opening: a retry after a timeout replays the payment instead of posting it twice.
  const { key: idempotencyKey } = useIdempotencyKey(isOpen);

  const numAmount = Number(amount) || 0;

  const proposedLines: AllocationLines = ownInvoice
    ? { [ownInvoice.id]: Math.min(numAmount, ownInvoice.outstanding) }
    : fifoAllocations(openInvoices ?? [], numAmount, date);
  const allocationLines: AllocationLines = manualLines ?? proposedLines;
  const allocationSummary = summarizeAllocation({
    amount: numAmount,
    lines: allocationLines,
    openingOutstanding: nonInvoiceOutstanding,
  });
  const hasExcess = allocationSummary.excess > ALLOCATION_TOLERANCE;
  const allocationValid =
    !isAllocationFlow ||
    (!!openInvoices &&
      invalidAllocationIds(openInvoices, allocationLines, date).size === 0 &&
      allocationSummary.remainder >= -ALLOCATION_TOLERANCE);
  // Becomes a deposit once the user has seen it (OverpaymentChoice); before that the server refuses it.
  const showsOverpayment = isAllocationFlow && numAmount > 0 && (hasExcess || serverOverpayment);
  const spreadLines = hasExcess ? spreadExcess(openInvoices ?? [], allocationLines, allocationSummary.excess, date) : allocationLines;

  const mutation = useMutation({
    mutationFn: (data: any) => {
      // Deposit refunds must use the deposit refund endpoint (it decrements
      // depositBalance and posts the right JV); /payments would post the wrong journal.
      if (data.__depositRefund) {
        const path = data.__depositRefund.path;
        return api.post(path, depositRefundBody(data), { idempotencyKey });
      }
      return api.post('/payments', data, { idempotencyKey });
    },
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ['payments'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['purchase-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoice-detail'] });
      queryClient.invalidateQueries({ queryKey: ['purchase-invoice-detail'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['vendor-deposits'] });
      queryClient.invalidateQueries({ queryKey: ['customer-deposits'] });
      queryClient.invalidateQueries({ queryKey: ['open-invoices'] });
      // Refresh 'Dari Pembayaran' section on any invoice detail drawer currently open.
      queryClient.invalidateQueries({ queryKey: ['invoice-related-attachments'] });
      // A deposit refund answers { cashRefunded, applications, refundPaymentId, ... }: the refund
      // Payment takes the transfer proof like any other payment.
      setError('');
      setSavedId(res.data?.id || res.data?.payment?.id || res.data?.refundPaymentId || 'success');
      const credit = res.data?.depositCredit;
      if (credit?.paymentNumber) setSavedDeposit({ paymentNumber: credit.paymentNumber, amount: Number(credit.amount) });
    },
    onError: (err: any) => {
      const code: string | undefined = err.response?.data?.code;
      const message: string = err.response?.data?.error || t('paymentModal.saveFailed');
      if (code === 'PAYMENT_OVERPAYMENT') {
        // The server's opening balance left more than the form estimated: offer the deposit choice.
        setServerOverpayment(true);
        setError(message);
        return;
      }
      if (code && STALE_ALLOCATION_CODES.has(code)) {
        // Another payment or a cancel moved an Invoice since the list was read.
        void refetchOpenInvoices();
        setError(`${message} ${t('paymentModal.allocation.staleList')}`);
        return;
      }
      setError(refundErrorMessage(err, t('paymentModal.saveFailed')));
    },
  });

  // Split totals & validation
  const splitsTotal = splits.reduce((s, sp) => s + (Number(sp.amount) || 0), 0);
  const splitsRemaining = numAmount - splitsTotal;
  const splitsValid = splitMode
    ? splits.length > 0 &&
      splits.every((sp) => sp.accountId && Number(sp.amount) > 0) &&
      Math.abs(splitsRemaining) < 0.01
    : true;

  // Whole cents, no tolerance: the server refuses a cent above the limit.
  const refundExceedsLimit = !!refundable && Math.round(numAmount * 100) > Math.round(Number(refundable.total) * 100);

  const canSubmit =
    partyId &&
    numAmount > 0 &&
    (!isRefund || (!!refundSourcePaymentId && !refundExceedsLimit)) &&
    !mutation.isPending &&
    (splitMode ? splitsValid : !!accountId) &&
    allocationValid;

  /** The first thing Save still waits for. */
  const missingHint = (): string | undefined => {
    if (canSubmit || mutation.isPending) return undefined;
    if (!partyId) return isReceiveFlow ? t('paymentModal.missing.customer') : t('paymentModal.missing.supplier');
    if (isRefund && !refundSourcePaymentId) return t('paymentModal.missing.source');
    if (!(numAmount > 0)) return t('paymentModal.missing.amount');
    if (refundExceedsLimit) return t('paymentModal.missing.refundLimit');
    if (splitMode ? !splitsValid : !accountId) return splitMode ? t('paymentModal.missing.splits') : t('paymentModal.missing.account');
    return openInvoices ? t('paymentModal.missing.allocation') : undefined;
  };

  const askAndSubmit = () =>
    questions.ask(unusualDates([{ label: t('paymentModal.date'), value: date, kind: 'event' }]), handleSubmit);

  const handleSubmit = () => {
    // Deposit refund path: send to /vendor-deposits/:id/refund or
    // /customer-deposits/:id/refund. The mutation reads __depositRefund
    // and rewrites the request body to the schema that endpoint expects.
    if (isRefund && isDepositRefund && selectedSource) {
      if (numAmount > selectedSource.remaining + 0.01) {
        setError(
          t('paymentModal.refundExceeds', {
            amount: formatRupiah(numAmount),
            remaining: formatRupiah(selectedSource.remaining),
          }),
        );
        return;
      }
      const isVendor = paymentType === 'VendorRefund';
      mutation.mutate({
        date,
        amount: numAmount,
        accountId,
        notes: notes || null,
        __depositRefund: {
          path: isVendor
            ? `/vendor-deposits/${selectedSource.id}/refund`
            : `/customer-deposits/${selectedSource.id}/refund`,
        },
      });
      return;
    }

    const primarySplitAccountId = () =>
      (splits.find((sp) => cashAccounts?.some((a: { id: string }) => a.id === sp.accountId)) ?? splits[0]).accountId;
    mutation.mutate(paymentBody({
      date,
      partyId,
      amount: numAmount,
      paymentType,
      // For split mode the server requires accountId to be one of the cash splits; use the first
      // split on a cash account as the "primary" cash reference.
      accountId: splitMode ? primarySplitAccountId() : accountId,
      referenceNo,
      notes,
      openInvoices: openInvoices ?? [],
      allocationLines,
      depositChosen: showsOverpayment,
      splits: splitMode ? splits : null,
      refundSourcePaymentId,
    }));
  };

  const updateSplit = (idx: number, patch: Partial<{ accountId: string; amount: number | ''; notes: string }>) => {
    setSplits((prev) => prev.map((sp, i) => (i === idx ? { ...sp, ...patch } : sp)));
  };
  const addSplit = () => {
    // Auto-fill remaining as default amount for new row
    setSplits((prev) => [
      ...prev,
      { accountId: '', amount: splitsRemaining > 0 ? Number(splitsRemaining.toFixed(2)) : '', notes: '' },
    ]);
  };
  const removeSplit = (idx: number) => {
    if (splits.length <= 1) return;
    splitKeys.splice(idx, 1);
    setSplits((prev) => prev.filter((_, i) => i !== idx));
  };

  const isReceive = paymentType === 'Receive';
  const isVendorRefund = paymentType === 'VendorRefund';

  const typeLabel = isRefund
    ? (isVendorRefund ? t('paymentModal.type.vendorRefund') : t('paymentModal.type.customerRefund'))
    : (isReceive ? t('paymentModal.title.receive') : t('paymentModal.title.pay'));

  const accountOptions = (list?: any[]) =>
    (list ?? []).map((a: any) => ({ value: String(a.id), label: `${a.accountNumber} · ${a.name}` }));

  const typeButtons: Array<{ type: PaymentType; label: string; icon: React.ReactNode }> = [
    { type: 'Receive', label: t('paymentModal.type.receive'), icon: <TrendingDown aria-hidden /> },
    { type: 'Pay', label: t('paymentModal.type.pay'), icon: <TrendingUp aria-hidden /> },
    { type: 'CustomerRefund', label: t('paymentModal.type.customerRefund'), icon: <RotateCcw aria-hidden /> },
    { type: 'VendorRefund', label: t('paymentModal.type.vendorRefund'), icon: <RotateCcw aria-hidden /> },
  ];

  return (
    <FormDialog
      open={isOpen}
      onClose={onClose}
      title={typeLabel}
      description={t('paymentModal.draftUnsaved')}
      size="lg"
      className="sm:max-w-xl"
      busy={mutation.isPending}
      saved={!!savedId}
      submitLabel={t('paymentModal.save')}
      onSubmit={askAndSubmit}
      submitDisabled={!canSubmit}
      submitHint={missingHint()}
      footer={
        savedId ? (
          <Button className="h-11 sm:h-9" onClick={onClose}>
            {t('paymentModal.done')}
          </Button>
        ) : undefined
      }
    >
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium text-foreground">{t('paymentModal.typeLegend')}</legend>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {typeButtons.map(({ type, label, icon }) => (
            <Button
              key={type}
              type="button"
              variant={paymentType === type ? 'primary' : 'outline'}
              aria-pressed={paymentType === type}
              className="h-11 sm:h-9"
              onClick={() => {
                setPaymentType(type);
                setPartyId('');
                resetAllocation();
                setRefundSourcePaymentId('');
                if (type === 'VendorRefund' || type === 'CustomerRefund') setSplitMode(false);
              }}
            >
              {icon} {label}
            </Button>
          ))}
        </div>
      </fieldset>

      {isRefund && partyId && (
        <Field
          label={isDepositRefund ? t('paymentModal.source.labelDeposit') : t('paymentModal.source.label')}
          required
          hint={
            isDepositRefund ? (
              <>
                <Trans
                  t={t}
                  i18nKey="paymentModal.source.depositHint"
                  values={{ remaining: formatRupiah(selectedSource?.remaining ?? 0) }}
                  components={{ b: <span className="font-semibold" /> }}
                />
              </>
            ) : (
              <>
                {isVendorRefund ? t('paymentModal.source.hintSupplier') : t('paymentModal.source.hintCustomer')}
              </>
            )
          }
        >
          <DocumentPicker
            value={refundSourcePaymentId}
            onChange={setRefundSourcePaymentId}
            placeholder={t('paymentModal.source.choose')}
            noneText={t('paymentModal.source.none')}
            picker={sourcePicker}
            labelOf={(p) =>
              p.kind === 'deposit'
                ? t('paymentModal.source.depositOption', {
                    number: p.paymentNumber,
                    date: formatDate(p.date),
                    remaining: formatRupiah(p.remaining),
                  })
                : `${p.paymentNumber} • ${formatDate(p.date)} • ${formatRupiah(p.remaining)}`
            }
          />
        </Field>
      )}
      {isRefund && partyId && refundable && <RefundLimit refundable={refundable} />}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('paymentModal.date')}>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label={isReceiveFlow ? t('paymentModal.customer') : t('paymentModal.supplier')}>
          <OptionPicker
            value={partyId}
            onChange={choosePartyId}
            placeholder={t('paymentModal.choose')}
            {...partyPicker.pickerProps}
          />
        </Field>
      </div>

      {/* Without the list the picker cannot build its allocations and Save stays off, so say why. */}
      {isAllocationFlow && partyId && !openInvoices && openInvoicesFailed && (
        <Callout tone="danger" icon={<span className="sr-only">{t('paymentModal.srWarning')}</span>}>
          <p>{t('paymentModal.allocation.loadFailed')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2 min-h-11 sm:min-h-0"
            disabled={openInvoicesFetching}
            onClick={() => void refetchOpenInvoices()}
          >
            {t('paymentModal.allocation.loadRetry')}
          </Button>
        </Callout>
      )}

      {partyId && openInvoices && (
        <div className="space-y-2">
          {isAllocationFlow && openInvoices.length > 0 && (
            <AllocationPicker
              invoices={openInvoices}
              paymentDate={date}
              amount={numAmount}
              lines={allocationLines}
              mode={manualLines ? 'manual' : ownInvoice ? 'invoice' : 'fifo'}
              summary={allocationSummary}
              side={isReceive ? 'receivable' : 'payable'}
              onLinesChange={changeLines}
              onRefill={() => {
                setManualLines(null);
                setOwnInvoice(null);
              }}
            />
          )}

          {!isAllocationFlow && openInvoices.length > 0 && (
            <Callout tone="info" icon={<span className="sr-only">{t('paymentModal.srInfo')}</span>}>
              <p className="mb-2 font-medium">
                <Trans
                  t={t}
                  i18nKey="paymentModal.openInvoices"
                  count={openInvoices.length}
                  values={{ total: formatRupiah(totalInvoiceOutstanding) }}
                  components={{ num: <span className="num" /> }}
                />
              </p>
              <div
                role="region"
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                tabIndex={0}
                aria-label={t('paymentModal.openInvoicesList')}
                className="max-h-28 space-y-1 overflow-y-auto text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {openInvoices.map((inv) => (
                  <div key={inv.id} className="flex justify-between gap-2">
                    <span>
                      {inv.invoiceNumber} ({formatDate(inv.date)})
                    </span>
                    <span className="num shrink-0">{formatRupiah(Number(inv.outstanding))}</span>
                  </div>
                ))}
              </div>
            </Callout>
          )}

          {nonInvoiceOutstanding > 0 && (
            <Callout tone="warning" icon={<span className="sr-only">{t('paymentModal.srWarning')}</span>}>
              <Trans
                t={t}
                i18nKey={isReceive ? 'paymentModal.nonInvoiceReceivable' : 'paymentModal.nonInvoicePayable'}
                values={{ amount: formatRupiah(nonInvoiceOutstanding) }}
                components={{ num: <span className="num" /> }}
              />
            </Callout>
          )}

          {!isRefund && partyOutstanding > 0 && (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="min-h-11 sm:min-h-0"
              onClick={() => changeAmount(partyOutstanding)}
            >
              {t('paymentModal.fillFullAmount', { amount: formatRupiah(partyOutstanding) })}
            </Button>
          )}

          {!isRefund && partyOutstanding <= 0 && openInvoices.length === 0 && (
            <Callout tone="neutral" icon={<span className="sr-only">{t('paymentModal.srInfo')}</span>}>
              {isReceive ? t('paymentModal.noReceivable') : t('paymentModal.noPayable')}
            </Callout>
          )}
        </div>
      )}

      <Field
        label={isRefund ? t('paymentModal.amountRefund') : isReceive ? t('paymentModal.amountReceive') : t('paymentModal.amountPay')}
        error={refundExceedsLimit && refundable
          ? t('refundLimit.exceeds', { limit: formatRupiah(Number(refundable.total)) })
          : undefined}
      >
        <NumberInput
          ref={amountRef}
          step="0.01"
          value={amount}
          onChange={(e) => changeAmount(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="0"
          min={0}
          inputMode="decimal"
          className="h-10 text-right md:h-9"
        />
      </Field>

      {!isRefund && (
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground sm:min-h-0">
          <Checkbox checked={splitMode} onCheckedChange={(v) => setSplitMode(v === true)} />
          {t('paymentModal.split.toggle')}
        </label>
      )}

      {!splitMode ? (
        <Field label={t('paymentModal.cashAccount')}>
          <OptionPicker
            value={accountId}
            onChange={setAccountId}
            placeholder={t('paymentModal.chooseAccount')}
            options={accountOptions(cashAccounts)}
          />
        </Field>
      ) : (
        <section aria-label={t('paymentModal.split.section')} className="space-y-3 rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">
            {t('paymentModal.split.hint', { amount: numAmount > 0 ? formatRupiah(numAmount) : '0' })}
          </p>
          {splits.map((sp, idx) => {
            const n = idx + 1;
            return (
              <div
                key={splitKeys.keyOf(idx)}
                role="group"
                aria-label={t('paymentModal.split.row', { n })}
                className="grid grid-cols-1 items-start gap-2 rounded-md border border-border p-2 sm:grid-cols-12 sm:border-0 sm:p-0"
              >
                <div className="sm:col-span-5">
                  <OptionPicker
                    aria-label={t('paymentModal.split.rowAccount', { n })}
                    value={sp.accountId}
                    onChange={(v) => updateSplit(idx, { accountId: v })}
                    placeholder={t('paymentModal.chooseAccount')}
                    options={accountOptions(allAccounts)}
                  />
                </div>
                <div className="sm:col-span-3">
                  <NumberInput
                    step="0.01"
                    aria-label={t('paymentModal.split.rowAmount', { n })}
                    value={sp.amount}
                    onChange={(e) => updateSplit(idx, { amount: e.target.value === '' ? '' : Number(e.target.value) })}
                    placeholder="0"
                    min={0}
                    inputMode="decimal"
                    className="num h-10 text-right md:h-9"
                  />
                </div>
                <div className="sm:col-span-3">
                  <Input
                    aria-label={t('paymentModal.split.rowNotes', { n })}
                    value={sp.notes}
                    onChange={(e) => updateSplit(idx, { notes: e.target.value })}
                    placeholder={t('paymentModal.split.notesPlaceholder')}
                  />
                </div>
                <div className="sm:col-span-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-touch"
                    className="w-full text-danger-text sm:size-9"
                    onClick={() => removeSplit(idx)}
                    disabled={splits.length === 1}
                    aria-label={t('paymentModal.split.rowRemove', { n })}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
              </div>
            );
          })}
          <Button type="button" variant="ghost" size="sm" className="h-11 sm:h-8" onClick={addSplit}>
            <Plus aria-hidden /> {t('paymentModal.split.addRow')}
          </Button>
          <div className="flex justify-between border-t border-border pt-2 text-sm">
            <span className="text-muted-foreground">{t('paymentModal.split.total')}</span>
            <span className="num font-semibold">{formatRupiah(splitsTotal)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">{t('paymentModal.split.difference')}</span>
            <span
              className={cn('num font-semibold', Math.abs(splitsRemaining) < 0.01 ? 'text-success-text' : 'text-danger-text')}
            >
              {formatRupiah(splitsRemaining)}
            </span>
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('paymentModal.referenceNo')}>
          <Input value={referenceNo} onChange={(e) => setReferenceNo(e.target.value)} placeholder={t('paymentModal.referencePlaceholder')} />
        </Field>
        <Field label={t('paymentModal.notes')}>
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('paymentModal.notesPlaceholder')} />
        </Field>
      </div>

      {numAmount > 0 && (
        <Callout tone={isReceive ? 'success' : 'warning'} icon={<span className="sr-only">{t('paymentModal.srSummary')}</span>}>
          {isReceive ? t('paymentModal.summary.receiving') : t('paymentModal.summary.paying')}{' '}
          <span className="num text-base font-bold">{formatRupiah(numAmount)}</span>
          {partyOutstanding > 0 && numAmount >= partyOutstanding && ` · ${t('paymentModal.summary.settlesAll')}`}
        </Callout>
      )}

      {showsOverpayment && !savedId && (
        <OverpaymentChoice
          excess={allocationSummary.excess}
          side={isReceive ? 'receivable' : 'payable'}
          onSpread={spreadLines === allocationLines ? undefined : () => {
            setManualLines(spreadLines);
            setError('');
          }}
          onChangeAmount={() => {
            amountRef.current?.focus();
            amountRef.current?.select();
          }}
        />
      )}

      <ErrorAlert message={error} />

      {savedDeposit && (
        <Callout tone="success" icon={<span className="sr-only">{t('paymentModal.srInfo')}</span>}>
          {t('paymentModal.depositCreated', {
            number: savedDeposit.paymentNumber,
            amount: formatRupiah(savedDeposit.amount),
          })}
        </Callout>
      )}

      {savedId && savedId !== 'success' && (
        <div className="space-y-3 border-t border-border pt-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="size-4 text-success-text" aria-hidden />
            <span className="text-xs font-semibold text-success-text">
              {isDepositRefund ? t('paymentModal.depositRefundSaved') : t('paymentModal.saved')}
            </span>
            <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
              <Paperclip className="size-3" aria-hidden /> {t('paymentModal.transferProof')}
            </span>
          </div>
          <AttachmentPreview referenceType="payment" referenceId={savedId} />
          <AttachmentUpload referenceType="payment" referenceId={savedId} />
        </div>
      )}
      {savedId === 'success' && (
        <div className="flex items-center gap-2 border-t border-border pt-3" role="status">
          <CheckCircle2 className="size-4 text-success-text" aria-hidden />
          <span className="text-xs font-semibold text-success-text">
            {isDepositRefund ? t('paymentModal.depositRefundSaved') : t('paymentModal.saved')}
          </span>
        </div>
      )}
      {questions.dialog}
    </FormDialog>
  );
};

export default PaymentModal;
