import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '../lib/api';
import { formatRupiah } from '@/lib/format';
import { NumberInput } from '@/components/ui/number-input';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Field, DateInput } from '@/components/shared';
import { FormDialog } from './purchase-cash/FormDialog';
import { OptionPicker } from './purchase-cash/OptionPicker';
import { ErrorAlert } from './purchase-cash/ErrorAlert';
import { todayLocal } from '@/lib/date';
import { canRefundDepositCash } from './deposit-settle/access';
import { OffsetInvoicePicker, OffsetModeSwitch } from './deposit-settle/OffsetInvoicePicker';
import { allocationTotal, toAllocations, type OffsetAllocationMap, type OffsetMode } from './deposit-settle/allocations';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface Deposit {
  id: string;
  paymentNumber: string;
  party?: { id: string; name: string; outstandingAmount?: number };
  amount: number;
  remaining: number;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  deposit: Deposit | null;
}

const RefundVendorDepositModal: React.FC<Props> = ({ isOpen, onClose, deposit }) => {
  const { t } = useTranslation('purchasing');
  const today = todayLocal();
  const [date, setDate] = useState(today);
  const [offsetAmount, setOffsetAmount] = useState<number>(0);
  const [cashAmount, setCashAmount] = useState<number>(0);
  const [cashAccountId, setCashAccountId] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [offsetMode, setOffsetMode] = useState<OffsetMode>('fifo');
  const [allocations, setAllocations] = useState<OffsetAllocationMap>({});
  // A cash refund is a Payment (payment edit + deposit.refund); without them only the offset shows.
  const canCash = canRefundDepositCash();

  const queryClient = useQueryClient();

  // Hutang ke vendor (outstanding purchase invoice FIFO)
  const { data: partyOutstanding } = useQuery({
    queryKey: ['party-outstanding', deposit?.party?.id],
    queryFn: async () => {
      const res = await api.get(`/parties/${deposit!.party!.id}`);
      return Number(res.data?.outstandingAmount ?? 0);
    },
    enabled: isOpen && !!deposit?.party?.id,
  });

  const { data: cashAccounts } = useQuery({
    queryKey: ['cash-accounts'],
    queryFn: async () => {
      const res = await api.get('/coa/flat');
      const all: any[] = res.data.data ?? res.data;
      return all.filter((a: any) => !a.isGroup && a.accountType === 'ASSET' && a.accountNumber.startsWith('1.1'));
    },
    enabled: isOpen && canCash,
  });

  // No reset useEffect: parent uses `{refundTarget && <Modal key={id} ... />}`
  // so each deposit target gets a fresh mount + useState() defaults.

  const remaining = Number(deposit?.remaining ?? 0);
  const maxOffset = Math.min(remaining, Number(partyOutstanding ?? 0));
  const offset = offsetMode === 'choose' ? allocationTotal(allocations) : Number(offsetAmount || 0);
  const cash = canCash ? Number(cashAmount || 0) : 0;
  const total = offset + cash;
  const totalValid = total > 0 && total <= remaining + 0.01;

  const { key: idempotencyKey } = useIdempotencyKey(isOpen && !!deposit);
  const mutation = useMutation({
    mutationFn: (body: any) => api.post(`/vendor-deposits/${deposit!.id}/refund`, body, { idempotencyKey }),
    onSuccess: (res) => {
      const number = res.data?.refundPaymentNumber;
      toast.success(number ? t('refundDeposit.toastRefundPayment', { number }) : t('refundDeposit.toastDone'));
      queryClient.invalidateQueries({ queryKey: ['vendor-deposits'] });
      queryClient.invalidateQueries({ queryKey: ['payments'] });
      queryClient.invalidateQueries({ queryKey: ['purchase-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['deposit-offset-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['journals'] });
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      onClose();
    },
    onError: (err: any) => {
      setError(err.response?.data?.error || t('refundDeposit.errorFailed'));
    },
  });

  const setOffsetMax = () => setOffsetAmount(Number(maxOffset.toFixed(2)));
  const setCashRest = () => {
    const rest = Math.max(0, Number((remaining - offset).toFixed(2)));
    setCashAmount(rest);
  };

  const handleSubmit = () => {
    setError('');
    if (!totalValid) { setError(t('refundDeposit.errorTotal')); return; }
    if (cash > 0 && !cashAccountId) { setError(t('refundDeposit.errorCashAccount')); return; }
    if (offset > Number(partyOutstanding ?? 0) + 0.01) {
      setError(
        t('refundDeposit.errorOffsetExceeds', {
          offset: formatRupiah(offset),
          payable: formatRupiah(Number(partyOutstanding ?? 0)),
        }),
      );
      return;
    }
    mutation.mutate({
      date,
      offsetAmount: offset,
      ...(offsetMode === 'choose' && offset > 0 ? { allocations: toAllocations(allocations) } : {}),
      cashAmount: cash,
      cashAccountId: cash > 0 ? cashAccountId : null,
      notes: notes || null,
    });
  };

  if (!deposit) return null;

  const cashRest = Math.max(0, remaining - offset);

  return (
    <FormDialog
      open={isOpen}
      onClose={onClose}
      title={t('refundDeposit.title')}
      description={`${deposit.paymentNumber} · ${deposit.party?.name ?? ''}`}
      busy={mutation.isPending}
      submitLabel={t('refundDeposit.submit')}
      busyLabel={t('refundDeposit.submitting')}
      onSubmit={handleSubmit}
      submitDisabled={!totalValid}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2">
          <p className="text-xs font-semibold uppercase text-warning-text">{t('refundDeposit.remainingDeposit')}</p>
          <p className="num text-lg font-bold text-warning-text">{formatRupiah(remaining)}</p>
        </div>
        <div className="rounded-lg border border-info/30 bg-info-subtle px-3 py-2">
          <p className="text-xs font-semibold uppercase text-info-text">{t('refundDeposit.payableToSupplier')}</p>
          <p className="num text-lg font-bold text-info-text">{formatRupiah(Number(partyOutstanding ?? 0))}</p>
        </div>
      </div>

      <Field label={t('refundDeposit.date')}>
        <DateInput value={date} onChange={setDate} />
      </Field>

      <div className="space-y-1.5">
        <OffsetModeSwitch mode={offsetMode} onChange={setOffsetMode} />
        {offsetMode === 'choose' && deposit.party?.id ? (
          <OffsetInvoicePicker side="vendor" partyId={deposit.party.id} date={date} value={allocations} onChange={setAllocations} />
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="refund-offset" className="text-sm font-medium text-foreground">
                {t('refundDeposit.offsetLabel')}
              </label>
              <Button type="button" variant="link" size="sm" className="min-h-11 sm:min-h-0" onClick={setOffsetMax}>
                {t('refundDeposit.max', { amount: formatRupiah(maxOffset) })}
              </Button>
            </div>
            <NumberInput
              id="refund-offset"
              min={0}
              inputMode="decimal"
              value={offsetAmount || ''}
              onChange={(e) => setOffsetAmount(Number(e.target.value) || 0)}
              className="h-10 text-right md:h-9"
              placeholder="0"
            />
          </>
        )}
      </div>

      {canCash ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="refund-cash" className="text-sm font-medium text-foreground">
              {t('refundDeposit.cashLabel')}
            </label>
            <Button type="button" variant="link" size="sm" className="min-h-11 sm:min-h-0" onClick={setCashRest}>
              {t('refundDeposit.rest', { amount: formatRupiah(cashRest) })}
            </Button>
          </div>
          <NumberInput
            id="refund-cash"
            min={0}
            inputMode="decimal"
            value={cashAmount || ''}
            onChange={(e) => setCashAmount(Number(e.target.value) || 0)}
            className="h-10 text-right md:h-9"
            placeholder="0"
          />
          {Number(cashAmount) > 0 && (
            <OptionPicker
              aria-label={t('refundDeposit.cashAccountAria')}
              value={cashAccountId}
              onChange={setCashAccountId}
              placeholder={t('refundDeposit.cashAccountPlaceholder')}
              options={(cashAccounts || []).map((a: any) => ({ value: String(a.id), label: `${a.accountNumber} · ${a.name}` }))}
              className="mt-2"
            />
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t('refundDeposit.cashNoRight')}</p>
      )}

      <Field label={t('refundDeposit.notesOptional')}>
        <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>

      <div className="space-y-1 rounded-lg border border-border bg-muted px-3 py-2 text-sm">
        <div className="flex justify-between gap-2">
          <span className="text-muted-foreground">{t('refundDeposit.settlementTotal')}</span>
          <span className="num font-semibold">{formatRupiah(total)}</span>
        </div>
        <div className="flex justify-between gap-2 text-muted-foreground">
          <span>{t('refundDeposit.remainingAfter')}</span>
          <span className="num">{formatRupiah(Math.max(0, remaining - total))}</span>
        </div>
      </div>

      <ErrorAlert message={error} />
    </FormDialog>
  );
};

export default RefundVendorDepositModal;
