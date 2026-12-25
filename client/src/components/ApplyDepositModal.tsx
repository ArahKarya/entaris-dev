import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import api from '../lib/api';
import { formatRupiah, formatDate } from '@/lib/format';
import { NumberInput } from '@/components/ui/number-input';
import { DateInput, Field, LoadingState } from '@/components/shared';
import { todayLocal } from '@/lib/date';
import { applyDateFloor, applyDateIssue, applyErrorHintKey } from '@/lib/depositApplyDate';
import { cn } from '@/lib/utils';
import { FormDialog } from './purchase-cash/FormDialog';
import { ErrorAlert, Callout } from './purchase-cash/ErrorAlert';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface ApplyDepositModalProps {
  isOpen: boolean;
  onClose: () => void;
  purchaseInvoiceId: string;
  partyId: string;
  invoiceOutstanding: number;
  /** Invoice date: the application date may not fall before it. */
  invoiceDate: string;
}

const ApplyDepositModal: React.FC<ApplyDepositModalProps> = ({
  isOpen, onClose, purchaseInvoiceId, partyId, invoiceOutstanding, invoiceDate,
}) => {
  const { t } = useTranslation('finance');
  const [selectedDepositId, setSelectedDepositId] = useState('');
  const [amount, setAmount] = useState<number | ''>('');
  const [date, setDate] = useState(() => todayLocal());
  const [error, setError] = useState('');

  const queryClient = useQueryClient();

  const { data: deposits, isLoading } = useQuery({
    queryKey: ['vendor-deposit-balance', partyId],
    queryFn: async () => {
      const res = await api.get(`/vendor-deposits/balance/${partyId}`);
      return res.data;
    },
    enabled: isOpen && !!partyId,
  });

  // No reset useEffect here: parent uses `{isOpen && <Modal .../>}` so each
  // open is a fresh mount and the useState() defaults above run again.

  // Auto-fill amount when deposit is selected
  useEffect(() => {
    if (selectedDepositId && deposits?.data) {
      const dep = deposits.data.find((d: any) => d.id === selectedDepositId);
      if (dep) {
        const suggested = Math.min(dep.remaining, invoiceOutstanding);
        setAmount(suggested);
      }
    }
  }, [selectedDepositId, deposits, invoiceOutstanding]);

  const { key: idempotencyKey } = useIdempotencyKey();
  const mutation = useMutation({
    mutationFn: (data: any) => api.post('/vendor-deposits/apply', data, { idempotencyKey }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['purchase-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['purchase-invoice-detail'] });
      queryClient.invalidateQueries({ queryKey: ['vendor-deposits'] });
      queryClient.invalidateQueries({ queryKey: ['vendor-deposit-balance'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      onClose();
    },
    onError: (err: any) => {
      const message: string = err.response?.data?.error || t('applyDepositModal.applyFailed');
      const hint = applyErrorHintKey(err.response?.data?.code);
      setError(hint ? `${message} ${t(`applyDepositModal.errorHints.${hint}`)}` : message);
    },
  });

  const selectedDeposit = deposits?.data?.find((d: { id: string; date?: string }) => d.id === selectedDepositId);
  const today = todayLocal();
  const dateFloor = applyDateFloor(selectedDeposit?.date ?? null, invoiceDate);
  const dateIssue = applyDateIssue(date, dateFloor, today);
  const numAmount = Number(amount) || 0;
  const canSubmit = selectedDepositId && numAmount > 0 && !dateIssue && !mutation.isPending;

  const handleSubmit = () => {
    mutation.mutate({
      depositPaymentId: selectedDepositId,
      purchaseInvoiceId,
      amount: numAmount,
      date,
    });
  };

  const availableDeposits = deposits?.data ?? [];

  return (
    <FormDialog
      open={isOpen}
      onClose={onClose}
      title={t('applyDepositModal.title')}
      description={t('applyDepositModal.description')}
      busy={mutation.isPending}
      submitLabel={t('applyDepositModal.submit')}
      busyLabel={t('applyDepositModal.busy')}
      onSubmit={handleSubmit}
      submitDisabled={!canSubmit}
    >
      <Callout tone="info">
        <Trans
          t={t}
          i18nKey="applyDepositModal.outstanding"
          values={{ amount: formatRupiah(invoiceOutstanding) }}
          components={{ num: <span className="num font-bold" /> }}
        />
      </Callout>

      {isLoading ? (
        <LoadingState label={t('applyDepositModal.loading')} />
      ) : availableDeposits.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{t('applyDepositModal.empty')}</p>
      ) : (
        <>
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium text-foreground">{t('applyDepositModal.choose')}</legend>
            {availableDeposits.map((dep: any) => (
              // eslint-disable-next-line jsx-a11y/control-has-associated-label -- accessible name comes from the button's text children
              <button
                key={dep.id}
                type="button"
                aria-pressed={selectedDepositId === dep.id}
                onClick={() => setSelectedDepositId(dep.id)}
                className={cn(
                  'min-h-11 w-full rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selectedDepositId === dep.id
                    ? 'border-primary bg-primary-subtle'
                    : 'border-border hover:border-border-strong hover:bg-accent',
                )}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{dep.paymentNumber}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDate(dep.date)} · {dep.account?.name}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="num text-sm font-bold text-foreground">{formatRupiah(dep.remaining)}</p>
                    <p className="text-xs text-muted-foreground">{t('applyDepositModal.ofAmount', { amount: formatRupiah(dep.amount) })}</p>
                  </div>
                </div>
              </button>
            ))}
          </fieldset>

          {selectedDepositId && (
            <>
              <Field
                label={t('applyDepositModal.date')}
                required
                error={dateIssue ? t(`applyDepositModal.dateIssues.${dateIssue}`, { floor: dateFloor ? formatDate(`${dateFloor}T00:00:00`) : '' }) : undefined}
              >
                <DateInput value={date} onChange={setDate} min={dateFloor ?? undefined} max={today} required />
              </Field>
              <Field label={t('applyDepositModal.amount')}>
                <NumberInput
                  step="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value === '' ? '' : Number(e.target.value))}
                  placeholder="0"
                  min={0}
                  inputMode="decimal"
                  className="h-10 text-right md:h-9"
                />
              </Field>
            </>
          )}
        </>
      )}

      <ErrorAlert message={error} />
    </FormDialog>
  );
};

export default ApplyDepositModal;
