/**
 * Opening balance per employee (plan step 10, open question #25): names who owes part of the advance
 * account's balance that no payment request or cash book row explains. Posts no journal; the server
 * caps the amount at that unexplained balance. Needs journal.control.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, Field, withValidDates } from '@/components/shared';
import { employeeOptions, useCashBookEmployees } from '@/components/cash-book/cash-book-advance';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { apiError } from '@/components/fixed-assets/errors';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { MoneyInput } from '../MoneyInput';
import { PR_ENDPOINT } from '../payment-request';

export function AdvanceOpeningDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>{open && <OpeningForm onClose={onClose} />}</DialogContent>
    </Dialog>
  );
}

function OpeningForm({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('finance');
  const qc = useQueryClient();
  const { key: idempotencyKey } = useIdempotencyKey();
  const [employeeId, setEmployeeId] = useState('');
  const [amount, setAmount] = useState<number | null>(null);
  const [asOf, setAsOf] = useState('');
  const [notes, setNotes] = useState('');
  const employees = useCashBookEmployees();
  const options = useMemo(() => employeeOptions(employees.data ?? []), [employees.data]);

  const save = useMutation({
    mutationFn: () =>
      api.post(
        `${PR_ENDPOINT}/advances/openings`,
        { employeeId, amount, ...(asOf ? { asOf } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) },
        { idempotencyKey },
      ),
    onSuccess: async () => {
      toast.success(t('advanceBalances.opening.saved'));
      onClose();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['payment-requests'] }),
        qc.invalidateQueries({ queryKey: ['cash-book-drafts'] }),
      ]);
    },
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('advanceBalances.opening.title')}</DialogTitle>
        <DialogDescription>{t('advanceBalances.opening.description')}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 sm:grid-cols-2">
        <ComboField
          label={t('advanceBalances.opening.employee')}
          required
          value={employeeId}
          onChange={setEmployeeId}
          options={options}
          placeholder={t('advanceEmployee.placeholder')}
          searchPlaceholder={t('advanceEmployee.search')}
          loading={employees.isLoading}
          error={employees.isError ? t('advanceEmployee.loadFailed') : undefined}
          className="sm:col-span-2"
        />
        <Field label={t('advanceBalances.opening.amount')} required>
          {(c) => <MoneyInput {...c} value={amount} onChange={setAmount} />}
        </Field>
        <Field label={t('advanceBalances.opening.day')} hint={t('advanceBalances.opening.dayHint')}>
          {(c) => <DateInput {...c} value={asOf} onChange={setAsOf} />}
        </Field>
        <Field label={t('advanceBalances.opening.notes')} className="sm:col-span-2">
          <Textarea rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>
      {save.isError && <p role="alert" className="text-sm text-danger-text">{apiError(save.error, t('advanceBalances.opening.failed'))}</p>}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" disabled={save.isPending}>{t('advanceBalances.opening.close')}</Button>
        </DialogClose>
        <Button onClick={withValidDates(() => save.mutate())} loading={save.isPending} disabled={!employeeId || !amount}>{t('advanceBalances.opening.save')}</Button>
      </DialogFooter>
    </>
  );
}
