/**
 * "Kasbon dibelanjakan" (plan step 10, open question #15): an employee who spent the advance brings
 * receipts and what is left. Recorded as two draft rows, the whole advance returned and the receipts
 * paid out, so the cash moves by the difference. Nothing is posted here.
 */
import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { DateInput, Field, type ComboboxOption, withValidDates } from '@/components/shared';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import { formatMoney } from '@/components/payment-requests/payment-request';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { CB_ENDPOINT, errorLines, type DraftRow } from './cash-book';
import { advanceInDraft, advanceSpentRows, employeeOptions, useCashBookEmployees } from './cash-book-advance';

interface FormProps {
  draftId: string;
  /** The page date: the date of both rows until the user changes it. */
  entryDate: string;
  rows: readonly DraftRow[];
  accountOptions: ComboboxOption[];
  onClose: () => void;
  onAdded: () => Promise<void>;
}

export function AdvanceSpentDialog({ open, ...form }: FormProps & { open: boolean }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && form.onClose()}>
      <DialogContent>{open && <SpentForm {...form} />}</DialogContent>
    </Dialog>
  );
}

function SpentForm({ draftId, entryDate, rows, accountOptions, onClose, onAdded }: FormProps) {
  const { t } = useTranslation('finance');
  const { key: idempotencyKey } = useIdempotencyKey();
  const [employeeId, setEmployeeId] = useState('');
  const [date, setDate] = useState(entryDate);
  /** undefined = not typed: the whole remaining advance. */
  const [typedAdvance, setTypedAdvance] = useState<number | null>();
  const [spent, setSpent] = useState<number | null>(null);
  const [description, setDescription] = useState('');
  const [accountId, setAccountId] = useState('');

  const employees = useCashBookEmployees(date, !!date);
  const options = useMemo(() => employeeOptions(employees.data ?? []), [employees.data]);
  const employee = employees.data?.find((e) => e.id === employeeId);
  const remaining = employee ? Math.max(0, employee.cashBookRemaining + advanceInDraft(rows, employee.id, date)) : 0;
  const advance = typedAdvance !== undefined ? typedAdvance : remaining || null;
  const net = advance !== null && spent !== null ? Math.round((advance - spent) * 100) / 100 : null;
  const ready = !!employee && !!date && !!advance && !!spent && description.trim() !== '';

  const add = useMutation({
    mutationFn: async () => {
      if (!employee || !advance || !spent) return;
      const body = { rows: advanceSpentRows({ employeeId: employee.id, employeeName: employee.fullName, date, advance, spent, description, accountId }) };
      await api.post(`${CB_ENDPOINT}/${draftId}/rows`, body, { idempotencyKey });
    },
    onSuccess: async () => {
      await onAdded();
      toast.success(t('advanceSpent.added'));
      onClose();
    },
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('advanceSpent.title')}</DialogTitle>
        <DialogDescription>{t('advanceSpent.description')}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-4 sm:grid-cols-2">
        <ComboField
          label={t('advanceSpent.employee')}
          required
          value={employeeId}
          onChange={(v) => {
            setEmployeeId(v);
            setTypedAdvance(undefined);
          }}
          options={options}
          placeholder={t('advanceEmployee.placeholder')}
          searchPlaceholder={t('advanceEmployee.search')}
          loading={employees.isLoading}
          error={employees.isError ? t('advanceEmployee.loadFailed') : undefined}
        />
        <Field label={t('advanceSpent.date')} required>
          {(c) => <DateInput id={c.id} value={date} onChange={setDate} required />}
        </Field>
        <Field
          label={t('advanceSpent.advance')}
          required
          hint={employee ? t('advanceSpent.remaining', { amount: formatMoney(remaining) }) : undefined}
          error={employee && advance !== null && advance > remaining ? t('advanceEmployee.exceeded') : undefined}
        >
          {(c) => <MoneyInput {...c} value={advance} onChange={setTypedAdvance} />}
        </Field>
        <Field label={t('advanceSpent.spent')} required>
          {(c) => <MoneyInput {...c} value={spent} onChange={setSpent} />}
        </Field>
        <Field label={t('advanceSpent.what')} required className="sm:col-span-2">
          <Input value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} placeholder={t('advanceSpent.whatPlaceholder')} />
        </Field>
        <ComboField
          label={t('advanceSpent.account')}
          hint={t('advanceSpent.accountHint')}
          value={accountId}
          onChange={setAccountId}
          options={accountOptions}
          className="sm:col-span-2"
        />
      </div>
      {net !== null && (
        <p role="status" className="rounded-md bg-muted px-3 py-2 text-sm text-foreground">
          {net === 0
            ? t('advanceSpent.net.none')
            : t(net > 0 ? 'advanceSpent.net.in' : 'advanceSpent.net.out', { amount: formatMoney(Math.abs(net)) })}
        </p>
      )}
      {add.isError && (
        <ul role="alert" className="space-y-1 text-sm text-danger-text">
          {errorLines(add.error, t('advanceSpent.failed')).map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" disabled={add.isPending}>{t('advanceSpent.cancel')}</Button>
        </DialogClose>
        <Button onClick={withValidDates(() => add.mutate())} loading={add.isPending} disabled={!ready}>{t('advanceSpent.submit')}</Button>
      </DialogFooter>
    </>
  );
}
