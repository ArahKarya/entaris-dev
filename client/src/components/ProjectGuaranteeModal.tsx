import { useState, useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import api from '../lib/api';
import { ShieldCheck } from 'lucide-react';
import { cap } from '@/lib/permissions';
import { exactRupiah, formatDate } from '@/lib/format';
import { RupiahField } from './purchase-cash/RupiahField';
import { ComboboxField } from './overlays/ComboboxField';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { DateInput, Field } from '@/components/shared';
import { FormError, OverlayBody, OverlayFooter, OverlayHeader } from './sales/dialog-parts-b';
import { dialogShellClass, moneyInputClass } from './sales/dialog-classes-b';
import { todayLocal } from '@/lib/date';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { useCashAccounts } from '@/hooks/useCashAccounts';
import { useOpeningCutover } from '@/hooks/useOpeningCutover';

/** Stored values (sent to the API as-is) and the key of their translated label. */
const GUARANTEE_TYPES = [
  { value: 'Penawaran', key: 'bid' },
  { value: 'Pelaksanaan', key: 'performance' },
  { value: 'Pemeliharaan', key: 'maintenance' },
  { value: 'Lainnya', key: 'other' },
] as const;

interface ProjectGuaranteeModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const ProjectGuaranteeModal: React.FC<ProjectGuaranteeModalProps> = ({ isOpen, onClose }) => {
  const { t } = useTranslation('finance');
  const today = todayLocal();

  const [date, setDate] = useState(today);
  const [partyId, setPartyId] = useState('');
  const [guaranteeType, setGuaranteeType] = useState('Penawaran');
  const [projectName, setProjectName] = useState('');
  const [referenceNo, setReferenceNo] = useState('');
  const [amount, setAmount] = useState<number | ''>('');
  const [accountId, setAccountId] = useState('');
  const [expectedReturnDate, setExpectedReturnDate] = useState('');
  const [notes, setNotes] = useState('');
  // A guarantee from before the cut-over date, already in the General Ledger: no journal, no cash account.
  const [registerOnly, setRegisterOnly] = useState(false);
  const [error, setError] = useState('');

  const queryClient = useQueryClient();

  useEffect(() => {
    if (isOpen) {
      setDate(today);
      setPartyId('');
      setGuaranteeType('Penawaran');
      setProjectName('');
      setReferenceNo('');
      setAmount('');
      setAccountId('');
      setExpectedReturnDate('');
      setNotes('');
      setRegisterOnly(false);
      setError('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Pemberi proyek bisa customer atau pihak lain — tampilkan semua pihak.
  const partyPicker = usePartyPicker({ selectedId: partyId || null, enabled: isOpen });

  // Cash/bank = mapped to Kas & Bank by id (E2-R19), the list the server accepts.
  const { data: cashAccounts } = useCashAccounts(isOpen);

  const cutover = useOpeningCutover(isOpen && registerOnly);

  const { key: idempotencyKey } = useIdempotencyKey(isOpen);
  const mutation = useMutation({
    mutationFn: (data: any) => api.post('/project-guarantees', data, { idempotencyKey }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['project-guarantees'] });
      queryClient.invalidateQueries({ queryKey: ['journals'] });
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      onClose();
    },
    onError: (err: any) => setError(err.response?.data?.error || t('projectGuaranteeModal.saveFailed')),
  });

  const numAmount = Number(amount) || 0;
  const dateError = registerOnly && cutover && date >= cutover
    ? t('projectGuaranteeModal.registerOnly.dateError', { date: formatDate(cutover) })
    : undefined;
  const canSubmit = date && !dateError && partyId && projectName.trim() && numAmount > 0
    && (registerOnly || accountId) && !mutation.isPending;

  const toggleRegisterOnly = (on: boolean) => {
    setRegisterOnly(on);
    setError('');
    // Today is never before the cut-over date, and the real deposit date is known only to the user.
    setDate(on ? '' : today);
  };

  const handleSubmit = () => {
    mutation.mutate({
      date,
      partyId,
      guaranteeType,
      projectName: projectName.trim(),
      referenceNo: referenceNo || null,
      amount: numAmount,
      ...(registerOnly ? { registerOnly: true } : { accountId }),
      expectedReturnDate: expectedReturnDate || null,
      notes: notes || null,
    });
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent size="md" className={dialogShellClass}>
        <form
          noValidate
          onSubmit={(e) => { e.preventDefault(); if (canSubmit) handleSubmit(); }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <OverlayHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldCheck className="size-5 text-success-text" aria-hidden />
              {t('projectGuaranteeModal.title')}
            </DialogTitle>
            <DialogDescription>{t('projectGuaranteeModal.description')}</DialogDescription>
          </OverlayHeader>

          <OverlayBody className="gap-4">
            {cap('journal.control') && (
              // eslint-disable-next-line jsx-a11y/label-has-associated-control -- wraps a Checkbox (button role)
              <label className="flex min-h-11 cursor-pointer items-start gap-3 sm:min-h-0">
                <Checkbox className="mt-0.5" checked={registerOnly} onCheckedChange={(v) => toggleRegisterOnly(v === true)} />
                <span>
                  <span className="text-sm font-medium text-foreground">{t('projectGuaranteeModal.registerOnly.label')}</span>
                  <span className="block text-xs text-muted-foreground">{t('projectGuaranteeModal.registerOnly.hint')}</span>
                </span>
              </label>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={t('projectGuaranteeModal.date')}
                required={registerOnly}
                hint={registerOnly && cutover ? t('projectGuaranteeModal.registerOnly.dateHint', { date: formatDate(cutover) }) : undefined}
                error={dateError}
              >
                <DateInput value={date} onChange={setDate} />
              </Field>
              <Field label={t('projectGuaranteeModal.type')}>
                {(control) => (
                  <Select value={guaranteeType} onValueChange={setGuaranteeType}>
                    <SelectTrigger {...control}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {GUARANTEE_TYPES.map((type) => (
                        <SelectItem key={type.value} value={type.value}>
                          {t(`projectGuarantees.guaranteeType.${type.key}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>

            <ComboboxField
              label={t('projectGuaranteeModal.party')}
              required
              {...partyPicker.pickerProps}
              value={partyId}
              onChange={setPartyId}
              placeholder={t('projectGuaranteeModal.partyPlaceholder')}
            />

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('projectGuaranteeModal.projectName')} required>
                <Input value={projectName} onChange={(e) => setProjectName(e.target.value)}
                  placeholder={t('projectGuaranteeModal.projectNamePlaceholder')} />
              </Field>
              <Field label={t('projectGuaranteeModal.referenceNo')}>
                <Input value={referenceNo} onChange={(e) => setReferenceNo(e.target.value)}
                  placeholder={t('projectGuaranteeModal.referencePlaceholder')} />
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('projectGuaranteeModal.amount')} required>
                {(control) => (
                  <RupiahField
                    id={control.id}
                    value={typeof amount === 'number' ? amount : 0}
                    onChange={(v) => setAmount(v === 0 ? '' : v)}
                    placeholder="0"
                    className={moneyInputClass}
                    aria-label={t('projectGuaranteeModal.amountLabel')}
                  />
                )}
              </Field>
              {!registerOnly && (
                <Field label={t('projectGuaranteeModal.account')} required>
                  {(control) => (
                    <Select value={accountId} onValueChange={setAccountId}>
                      <SelectTrigger {...control}><SelectValue placeholder={t('projectGuaranteeModal.accountPlaceholder')} /></SelectTrigger>
                      <SelectContent>
                        {cashAccounts?.map((a: any) => (
                          <SelectItem key={a.id} value={a.id}>{a.accountNumber} · {a.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              )}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('projectGuaranteeModal.returnDate')} hint={t('projectGuaranteeModal.returnDateHint')}>
                <DateInput value={expectedReturnDate} onChange={setExpectedReturnDate} />
              </Field>
              <Field label={t('projectGuaranteeModal.notes')}>
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('projectGuaranteeModal.notesPlaceholder')} />
              </Field>
            </div>

            {numAmount > 0 && (
              <div className="rounded-lg border border-border bg-muted/40 p-3" aria-live="polite">
                <p className="text-xs font-medium text-foreground">
                  <Trans
                    t={t}
                    i18nKey={registerOnly ? 'projectGuaranteeModal.registerOnly.summary' : 'projectGuaranteeModal.summary'}
                    values={{ amount: exactRupiah(numAmount) }}
                    components={{ b: <span className="text-base font-bold tabular-nums" /> }}
                  />
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {registerOnly
                    ? t('projectGuaranteeModal.registerOnly.noJournal')
                    : <Trans t={t} i18nKey="projectGuaranteeModal.journal" components={{ mono: <span className="font-mono" /> }} />}
                </p>
              </div>
            )}

            <FormError message={error} />
          </OverlayBody>

          <OverlayFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={mutation.isPending}>{t('projectGuaranteeModal.cancel')}</Button>
            </DialogClose>
            <Button type="submit" disabled={!canSubmit} loading={mutation.isPending}>
              {mutation.isPending
                ? t('projectGuaranteeModal.saving')
                : registerOnly ? t('projectGuaranteeModal.registerOnly.submit') : t('projectGuaranteeModal.submit')}
            </Button>
          </OverlayFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default ProjectGuaranteeModal;
