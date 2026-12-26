import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '../lib/api';
import { exactRupiah, formatDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { NumberInput } from '@/components/ui/number-input';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { DateInput, Field } from '@/components/shared';
import { FormError, OverlayBody, OverlayFooter, OverlayHeader } from './sales/dialog-parts-b';
import { NONE_VALUE, dialogShellClass } from './sales/dialog-classes-b';
import { settlementFigures } from './project-guarantee-utils';
import { todayLocal } from '@/lib/date';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { NO_CASH_ACCOUNTS, useCashAccounts } from '@/hooks/useCashAccounts';

interface Guarantee {
  id: string;
  guaranteeNumber: string;
  projectName: string;
  party?: { id: string; name: string };
  amount: number;
  outstanding: number;
  /** First day the server accepts (earliestSettlementDay). */
  earliestDay: string;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  guarantee: Guarantee | null;
}

// Settlement uang jaminan: dikembalikan (kas masuk) dan/atau hangus (beban),
// bisa parsial dan berulang sampai sisa habis. Sisa paling banyak Rp 1 bisa dibulatkan ke akun Pembulatan.
const SettleGuaranteeModal: React.FC<Props> = ({ isOpen, onClose, guarantee }) => {
  const { t } = useTranslation('finance');
  const today = todayLocal();
  const earliestDay = guarantee?.earliestDay ?? '';
  const [date, setDate] = useState(today < earliestDay ? earliestDay : today);
  const [returnAmount, setReturnAmount] = useState<number>(0);
  const [forfeitAmount, setForfeitAmount] = useState<number>(0);
  const [returnAccountId, setReturnAccountId] = useState('');
  const [expenseAccountId, setExpenseAccountId] = useState('');
  const [roundRequested, setRoundRequested] = useState(false);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');

  const queryClient = useQueryClient();

  const { data: accounts } = useQuery({
    queryKey: ['coa-flat'],
    queryFn: async () => {
      const res = await api.get('/coa/flat');
      return (res.data.data ?? res.data) as any[];
    },
    enabled: isOpen,
  });

  // Cash/bank = mapped to Kas & Bank by id (E2-R19), the list the server accepts.
  const { data: cashAccounts = NO_CASH_ACCOUNTS } = useCashAccounts(isOpen);
  const expenseAccounts = (accounts || []).filter(
    (a: any) => !a.isGroup && a.rootType === 'EXPENSE',
  );

  // No reset useEffect: parent mounts `{settleTarget && <Modal key={id} ... />}`
  // so each target gets a fresh mount + useState() defaults.

  const outstanding = Number(guarantee?.outstanding ?? 0);
  const figures = settlementFigures({
    outstanding, returned: Number(returnAmount || 0), forfeited: Number(forfeitAmount || 0), roundRequested,
  });
  const dateError = date && date < earliestDay ? t('settleGuaranteeModal.errors.date', { date: formatDate(earliestDay) }) : undefined;
  const canSubmit = figures.valid && !!date && !dateError;

  const { key: idempotencyKey } = useIdempotencyKey(isOpen ? guarantee?.id ?? null : null);
  const mutation = useMutation({
    mutationFn: (body: any) => api.post(`/project-guarantees/${guarantee!.id}/settle`, body, { idempotencyKey }),
    onSuccess: () => {
      toast.success(t('settleGuaranteeModal.saved'));
      queryClient.invalidateQueries({ queryKey: ['project-guarantees'] });
      queryClient.invalidateQueries({ queryKey: ['journals'] });
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      onClose();
    },
    onError: (err: any) => {
      setError(err.response?.data?.error || t('settleGuaranteeModal.saveFailed'));
    },
  });

  const setReturnMax = () => setReturnAmount(Number((outstanding - Number(forfeitAmount || 0)).toFixed(2)));
  const setForfeitRest = () => {
    const rest = Math.max(0, Number((outstanding - Number(returnAmount || 0)).toFixed(2)));
    setForfeitAmount(rest);
  };

  const handleSubmit = () => {
    setError('');
    if (Number(returnAmount) > 0 && !returnAccountId) { setError(t('settleGuaranteeModal.errors.returnAccount')); return; }
    mutation.mutate({
      date,
      returnAmount: Number(returnAmount) || 0,
      forfeitAmount: Number(forfeitAmount) || 0,
      returnAccountId: Number(returnAmount) > 0 ? returnAccountId : null,
      expenseAccountId: Number(forfeitAmount) > 0 && expenseAccountId ? expenseAccountId : null,
      ...(figures.rounded ? { roundRemainder: true } : {}),
      notes: notes || null,
    });
  };

  return (
    <Dialog open={isOpen && !!guarantee} onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent size="md" className={dialogShellClass}>
        <form
          noValidate
          onSubmit={(e) => { e.preventDefault(); if (canSubmit && !mutation.isPending) handleSubmit(); }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <OverlayHeader>
            <DialogTitle>{t('settleGuaranteeModal.title')}</DialogTitle>
            <DialogDescription>
              {guarantee?.guaranteeNumber} · {guarantee?.projectName} ({guarantee?.party?.name})
            </DialogDescription>
          </OverlayHeader>

          <OverlayBody>
            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2">
              <p className="text-xs font-semibold uppercase text-muted-foreground">{t('settleGuaranteeModal.outstanding')}</p>
              <p className="text-lg font-bold tabular-nums text-foreground">{exactRupiah(outstanding)}</p>
            </div>

            <Field
              label={t('settleGuaranteeModal.date')}
              hint={earliestDay ? t('settleGuaranteeModal.dateHint', { date: formatDate(earliestDay) }) : undefined}
              error={dateError}
            >
              <DateInput value={date} onChange={setDate} min={earliestDay || undefined} />
            </Field>

            <div className="grid gap-2">
              <Field label={t('settleGuaranteeModal.returnAmount')}>
                <NumberInput step="0.01" min={0} value={returnAmount || ''} onChange={(e) => setReturnAmount(Number(e.target.value) || 0)}
                  className="h-10 text-right tabular-nums md:h-9" placeholder="0" />
              </Field>
              <Button type="button" variant="link" size="sm" className="justify-self-end text-xs" onClick={setReturnMax}>
                {t('settleGuaranteeModal.max', { amount: exactRupiah(Math.max(0, outstanding - Number(forfeitAmount || 0))) })}
              </Button>
              {Number(returnAmount) > 0 && (
                <Field label={t('settleGuaranteeModal.returnAccount')} required>
                  {(control) => (
                    <Select value={returnAccountId} onValueChange={setReturnAccountId}>
                      <SelectTrigger {...control}><SelectValue placeholder={t('settleGuaranteeModal.returnAccountPlaceholder')} /></SelectTrigger>
                      <SelectContent>
                        {cashAccounts.map((a: any) => (
                          <SelectItem key={a.id} value={a.id}>{a.accountNumber} · {a.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              )}
            </div>

            <div className="grid gap-2">
              <Field label={t('settleGuaranteeModal.forfeitAmount')}>
                <NumberInput step="0.01" min={0} value={forfeitAmount || ''} onChange={(e) => setForfeitAmount(Number(e.target.value) || 0)}
                  className="h-10 text-right tabular-nums md:h-9" placeholder="0" />
              </Field>
              <Button type="button" variant="link" size="sm" className="justify-self-end text-xs" onClick={setForfeitRest}>
                {t('settleGuaranteeModal.rest', { amount: exactRupiah(Math.max(0, outstanding - Number(returnAmount || 0))) })}
              </Button>
              {Number(forfeitAmount) > 0 && (
                <Field label={t('settleGuaranteeModal.expenseAccount')}>
                  {(control) => (
                    <Select value={expenseAccountId || NONE_VALUE}
                      onValueChange={(v) => setExpenseAccountId(v === NONE_VALUE ? '' : v)}>
                      <SelectTrigger {...control}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE_VALUE}>{t('settleGuaranteeModal.expenseDefault')}</SelectItem>
                        {expenseAccounts.map((a: any) => (
                          <SelectItem key={a.id} value={a.id}>{a.accountNumber} · {a.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              )}
            </div>

            {figures.roundable > 0 && (
              // eslint-disable-next-line jsx-a11y/label-has-associated-control -- wraps a Checkbox (button role)
              <label className="flex min-h-11 cursor-pointer items-start gap-3 sm:min-h-0">
                <Checkbox className="mt-0.5" checked={roundRequested} onCheckedChange={(v) => setRoundRequested(v === true)} />
                <span>
                  <span className="text-sm font-medium text-foreground">
                    {t('settleGuaranteeModal.round', { amount: exactRupiah(figures.roundable) })}
                  </span>
                  <span className="block text-xs text-muted-foreground">{t('settleGuaranteeModal.roundHint')}</span>
                </span>
              </label>
            )}

            <Field label={t('settleGuaranteeModal.notes')}>
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
            </Field>

            <dl className="grid gap-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs" aria-live="polite">
              <div className="flex justify-between"><dt className="text-muted-foreground">{t('settleGuaranteeModal.total')}</dt><dd className="font-semibold tabular-nums">{exactRupiah(figures.total)}</dd></div>
              <div className="flex justify-between text-muted-foreground"><dt>{t('settleGuaranteeModal.after')}</dt><dd className="tabular-nums">{exactRupiah(figures.after)}</dd></div>
            </dl>

            <FormError message={figures.problem ? t(`settleGuaranteeModal.errors.${figures.problem}`) : error} />
          </OverlayBody>

          <OverlayFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={mutation.isPending}>{t('settleGuaranteeModal.cancel')}</Button>
            </DialogClose>
            <Button type="submit" disabled={!canSubmit} loading={mutation.isPending}>
              {!mutation.isPending && <CheckCircle2 aria-hidden />}
              {mutation.isPending ? t('settleGuaranteeModal.processing') : t('settleGuaranteeModal.submit')}
            </Button>
          </OverlayFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default SettleGuaranteeModal;
