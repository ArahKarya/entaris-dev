/**
 * Pay/post one EAM bill as a direct cash/bank journal or a vendor purchase invoice;
 * the expense account is preselected from the bill's default.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertCircle } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate, formatRupiah, toCents } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import { controlBase } from '@/components/ui/styles';
import { DateInput, Field, withValidDates } from '@/components/shared';
import { AccountPicker } from '@/components/fixed-assets/AccountPicker';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { JournalPreview } from '@/components/fixed-assets/JournalPreview';
import { apiError } from '@/components/fixed-assets/errors';
import { PR_ENDPOINT } from '../payment-request';
import { FinalAmountConfirm } from './FinalAmountConfirm';
import { KIND_META, type GaBill } from './eam-bills';
import { useTranslation } from 'react-i18next';
import { todayLocal } from '@/lib/date';
import { NO_CASH_ACCOUNTS, useCashAccounts } from '@/hooks/useCashAccounts';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { isBefore, unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

type Method = 'JOURNAL' | 'PURCHASE_INVOICE';

interface FlatAccount {
  id: string;
  accountNumber: string;
  name: string;
  rootType?: string;
}

interface EamBillPayDialogProps {
  bill: GaBill | null;
  onClose: () => void;
  onSuccess: () => void;
}

const METHODS: readonly Method[] = ['JOURNAL', 'PURCHASE_INVOICE'];

const toIsoDay = (d: string | null) => (d ? String(d).split('T')[0] : todayLocal());

/** A service bill is of the day of the service; the date of a tax is its due date, not the day it is paid. */
const defaultPaymentDate = (bill: GaBill): string => (bill.kind === 'SERVICE_LOG' ? toIsoDay(bill.date) : todayLocal());

export function EamBillPayDialog({ bill, onClose, onSuccess }: EamBillPayDialogProps) {
  const { t } = useTranslation('eam');
  const open = bill !== null;
  const [method, setMethod] = useState<Method>('JOURNAL');
  const [accountId, setAccountId] = useState('');
  const [creditAccountId, setCreditAccountId] = useState('');
  const [partyId, setPartyId] = useState('');
  const [amount, setAmount] = useState<number | ''>('');
  /** The amount that was confirmed as final; typing another one asks again. */
  const [confirmedAmount, setConfirmedAmount] = useState<number | null>(null);
  const [date, setDate] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (bill) {
      setMethod('JOURNAL');
      setAccountId('');
      setCreditAccountId('');
      setPartyId('');
      setAmount(bill.amount || '');
      setConfirmedAmount(null);
      setDate(defaultPaymentDate(bill));
      setDueDate('');
      setNotes('');
      setError('');
    }
  }, [bill]);

  // What the server accepts as the expense of a bill (PURCHASE_LINE_RULE): expense and prepaid expense accounts.
  const accountsQuery = useQuery({
    queryKey: ['coa-flat', 'purchase_line'],
    queryFn: async () => (await api.get<FlatAccount[]>('/coa/flat', { params: { rule: 'purchase_line' } })).data,
    enabled: open,
  });
  const accounts = accountsQuery.data;
  // A service log paid by journal posts under the vehicle journal rule (E7-R6): debit an EXPENSE
  // account only. The other bills may also be booked to a prepaid expense account.
  const vehicleJournal = bill?.kind === 'SERVICE_LOG' && method === 'JOURNAL';
  const systemQuery = useQuery({
    queryKey: ['system-accounts'],
    queryFn: async () =>
      (await api.get<{ mappings: Record<string, Array<{ accountId: string; accountNumber: string; accountName: string }>> }>('/system-accounts')).data,
    enabled: open,
    retry: false,
  });

  const vendorPicker = usePartyPicker({
    type: 'Supplier',
    activeOnly: true,
    selectedId: partyId || null,
    enabled: open && method === 'PURCHASE_INVOICE',
  });

  // Preselect the expense account matching the bill's default account number.
  useEffect(() => {
    if (!bill || !accounts || accountId) return;
    const def = accounts.find((a) => a.accountNumber === bill.defaultAccountNumber);
    if (def) setAccountId(def.id);
    // Only when the accounts arrive or the bill changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, bill]);

  const apMapped = systemQuery.data?.mappings.AP?.[0];
  const expenseAccounts = useMemo(
    () => (accounts ?? []).filter((a) => !vehicleJournal || a.rootType === 'EXPENSE'),
    [accounts, vehicleJournal],
  );
  // The credit side of a journal payment: accounts mapped to Kas & Bank by id (E2-R19), every bill kind.
  const { data: cashAccounts = NO_CASH_ACCOUNTS, isLoading: cashLoading } = useCashAccounts(open);

  // The vehicle journal posts the log's own biaya and tanggal (the server refuses others): show those.
  useEffect(() => {
    if (!bill || !vehicleJournal) return;
    setAmount(bill.amount || '');
    setDate(toIsoDay(bill.date));
  }, [bill, vehicleJournal]);

  // Switching to a narrower list drops a pick it no longer offers.
  useEffect(() => {
    if (!accounts) return;
    if (accountId && !expenseAccounts.some((a) => a.id === accountId)) setAccountId('');
    if (creditAccountId && !cashAccounts.some((a) => a.id === creditAccountId)) setCreditAccountId('');
    // Only when the offered lists change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expenseAccounts, cashAccounts]);

  const billed = Number(bill?.amount) || 0;
  const amountDiffers = billed > 0 && amount !== '' && toCents(Number(amount)) !== toCents(billed);
  const amountConfirmed = amountDiffers && confirmedAmount === amount;

  const { key: idempotencyKey } = useIdempotencyKey(bill ? `${bill.kind}:${bill.id}` : null);
  const mutation = useMutation({
    mutationFn: () =>
      api.post(`${PR_ENDPOINT}/eam/${bill!.kind}/${bill!.id}/pay`, {
        method,
        accountId: accountId || null,
        creditAccountId: method === 'JOURNAL' ? creditAccountId || null : null,
        partyId: method === 'PURCHASE_INVOICE' ? partyId || null : null,
        amount: amount === '' ? null : Number(amount),
        ...(amountConfirmed && { confirmFinalAmount: true }),
        date: date || null,
        dueDate: method === 'PURCHASE_INVOICE' ? dueDate || null : null,
        notes: notes || null,
      }, { idempotencyKey }),
    onSuccess: () => {
      toast.success(method === 'JOURNAL' ? t('eamBills.pay.journalPosted') : t('eamBills.pay.invoiceCreated'));
      onSuccess();
    },
    onError: (e) => setError(apiError(e, t('eamBills.pay.postFailed'))),
  });

  // The message is about the values it was made for: it goes as soon as one of them is corrected.
  useEffect(() => setError(''), [method, accountId, creditAccountId, partyId, amount, date, dueDate]);

  const questions = useSaveQuestions();
  const submit = () => {
    setError('');
    if (!accountId) return setError(t('eamBills.pay.expenseRequired'));
    if (method === 'JOURNAL' && !creditAccountId) return setError(t('eamBills.pay.cashRequired'));
    if (method === 'PURCHASE_INVOICE' && !partyId) return setError(t('eamBills.pay.supplierRequired'));
    if (!amount || Number(amount) <= 0) return setError(t('eamBills.pay.amountRequired'));
    if (amountDiffers && !amountConfirmed) return setError(t('eamBills.pay.confirmFinalRequired'));
    if (!date) return setError(t('eamBills.pay.dateRequired'));
    const dueOn = method === 'PURCHASE_INVOICE' ? dueDate : '';
    if (isBefore(dueOn, date)) return setError(t('eamBills.pay.dueBeforeDate'));
    const dates = unusualDates([
      // The vehicle journal takes the date of its service log: nothing to correct here.
      ...(vehicleJournal ? [] : [{ label: t('shared.date'), value: date, kind: 'event' as const }]),
      { label: t('eamBills.pay.dueDate'), value: dueOn, kind: 'due', from: date },
    ]);
    questions.ask(dates, () => mutation.mutate());
  };

  const label = (list: readonly FlatAccount[], id: string) => {
    const a = list.find((x) => x.id === id);
    return a ? `${a.accountNumber} · ${a.name}` : null;
  };
  const value = formatRupiah(Number(amount) || 0);
  const meta = bill ? KIND_META[bill.kind] : null;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !mutation.isPending && onClose()}>
      <DialogContent size="lg" hideClose={mutation.isPending}>
        {bill && meta && (
          <>
            <DialogHeader>
              <DialogTitle>{t('eamBills.pay.title')}</DialogTitle>
              <DialogDescription>
                {meta.label} · {bill.assetName ?? '—'}
              </DialogDescription>
            </DialogHeader>

            <div className="min-w-0 space-y-4">
              <div className="rounded-md border border-border bg-muted/50 px-3 py-2.5">
                <p className="text-sm font-medium text-foreground">{bill.description}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('eamBills.pay.requestedAmount')} <span className="num font-medium text-foreground">{formatRupiah(bill.amount)}</span>
                  {bill.notes ? ` · ${bill.notes}` : ''}
                </p>
                {bill.kind === 'VEHICLE_TAX' && bill.date && (
                  <p className="mt-1 text-xs text-muted-foreground">{t('eamBills.pay.billDueDate', { date: formatDate(bill.date) })}</p>
                )}
                {bill.items && bill.items.length > 0 && (
                  <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                    {bill.items.map((i, idx) => (
                      <li key={idx} className="flex justify-between gap-4">
                        <span>
                          {i.itemName} ({i.quantity} {i.uom})
                        </span>
                        <span className="num">{formatRupiah(i.unitPrice * i.quantity)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <fieldset>
                <legend className="mb-1.5 text-sm font-medium text-foreground">{t('eamBills.pay.method')}</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {METHODS.map((m) => ({ value: m, title: t(`eamBills.pay.methods.${m}.title`), description: t(`eamBills.pay.methods.${m}.description`) })).map((o) => (
                    <label
                      key={o.value}
                      htmlFor={`ga-pay-method-${o.value}`}
                      className={cn(
                        'grid cursor-pointer grid-cols-[auto_1fr] items-start gap-x-2.5 rounded-md border px-3 py-2.5 transition-colors',
                        'focus-within:ring-2 focus-within:ring-ring',
                        method === o.value ? 'border-primary bg-primary-subtle' : 'border-border hover:bg-accent',
                      )}
                    >
                      <input
                        id={`ga-pay-method-${o.value}`}
                        type="radio"
                        name="ga-pay-method"
                        value={o.value}
                        checked={method === o.value}
                        onChange={() => setMethod(o.value)}
                        className="row-span-2 mt-1 size-4 accent-primary"
                      />
                      <span className="text-sm font-medium text-foreground">{o.title}</span>
                      <span className="text-xs text-muted-foreground">{o.description}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label={t('shared.date')} required>
                  {(control) => <DateInput id={control.id} value={date} onChange={setDate} disabled={vehicleJournal} />}
                </Field>
                <Field label={t('eamBills.pay.amount')}>
                  <NumberInput
                    step="0.01"
                    className={`${controlBase} h-10 px-3 md:h-9`}
                    inputMode="decimal"
                    value={amount}
                    disabled={vehicleJournal}
                    onChange={(e) => setAmount(e.target.value === '' ? '' : Number(e.target.value))}
                  />
                </Field>
              </div>
              {vehicleJournal && <p className="-mt-2 text-xs text-muted-foreground">{t('eamBills.pay.vehicleJournalFixed')}</p>}

              {amountDiffers && (
                <FinalAmountConfirm
                  amount={Number(amount)}
                  billed={billed}
                  checked={amountConfirmed}
                  onChange={(checked) => {
                    setConfirmedAmount(checked ? Number(amount) : null);
                    setError('');
                  }}
                />
              )}

              <AccountPicker
                label={t('eamBills.pay.expenseAccount')}
                required
                value={accountId}
                onChange={setAccountId}
                accounts={expenseAccounts}
                placeholder={t('eamBills.pay.expensePlaceholder')}
                loading={accountsQuery.isLoading}
              />

              {method === 'JOURNAL' ? (
                <AccountPicker
                  label={t('eamBills.pay.cashAccount')}
                  required
                  value={creditAccountId}
                  onChange={setCreditAccountId}
                  accounts={cashAccounts}
                  placeholder={t('eamBills.pay.cashPlaceholder')}
                  loading={cashLoading}
                />
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <ComboField
                    label={t('eamBills.pay.supplier')}
                    required
                    value={partyId}
                    onChange={setPartyId}
                    {...vendorPicker.pickerProps}
                    placeholder={t('eamBills.pay.supplierPlaceholder')}
                    searchPlaceholder={t('eamBills.pay.supplierSearch')}
                  />
                  <Field label={t('eamBills.pay.dueDate')}>
                    {(control) => <DateInput id={control.id} value={dueDate} onChange={setDueDate} />}
                  </Field>
                </div>
              )}

              <Field label={t('shared.notes')}>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder={t('eamBills.pay.optional')} />
              </Field>

              <JournalPreview
                title={t('eamBills.pay.preview')}
                lines={[
                  { side: 'DR', account: label(expenseAccounts, accountId) ?? t('eamBills.pay.pickExpense'), amount: value },
                  {
                    side: 'CR',
                    account:
                      method === 'JOURNAL'
                        ? label(cashAccounts, creditAccountId) ?? t('eamBills.pay.pickCash')
                        : apMapped
                          ? `${apMapped.accountNumber} · ${apMapped.accountName}`
                          : t('eamBills.pay.payables'),
                    amount: value,
                  },
                ]}
              />

              {error && (
                <div role="alert" className="flex items-start gap-2 rounded-md bg-danger-subtle px-3 py-2.5 text-sm text-danger-text">
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
                  <span>{error}</span>
                </div>
              )}
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline" disabled={mutation.isPending}>
                  {t('shared.cancel')}
                </Button>
              </DialogClose>
              <Button onClick={withValidDates(submit)} loading={mutation.isPending}>
                {method === 'JOURNAL' ? t('eamBills.pay.postJournal') : t('eamBills.pay.createInvoice')}
              </Button>
            </DialogFooter>
            {questions.dialog}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
