import React, { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '../lib/api';
import { Plus, Trash2, AlertCircle, CheckCircle2 } from 'lucide-react';
import { exactRupiah, formatDate, toCents } from '@/lib/format';
import { toastJournalWarnings } from '@/lib/journalWarnings';
import { RupiahField } from './purchase-cash/RupiahField';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { OptionPicker, type PickerOption } from '@/components/purchase-cash/OptionPicker';
import { ControlJournalFields } from '@/components/journal/ControlJournalFields';
import { controlBody, controlComplete, EMPTY_CONTROL, useControlNeed } from '@/components/journal/controlJournal';
import { DateInput, Field, withValidDates } from '@/components/shared';
import { FormError, PinnedBody, PinnedFooter, PinnedHeader, pinnedDialogClass } from '@/components/overlays/dialog-parts';
import { todayLocal } from '@/lib/date';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface Account {
  id: string;
  accountNumber: string;
  name: string;
  isGroup: boolean;
  isActive?: boolean;
}

/** GET /coa/flat?rule=manual_journal. */
interface PostableAccount {
  id: string;
  partyRole: string | null;
}

/** The server's text without its right code, dates as the rest of the screen writes them. */
const readableMessage = (text?: string): string | undefined =>
  text?.replace(/ \([a-z_]+\.[a-z_]+\)/g, '').replace(/\b\d{4}-\d{2}-\d{2}\b/g, (day) => formatDate(day));

interface JournalItem {
  id: string;
  accountId: string;
  partyId: string | null;
  debit: number;
  credit: number;
  description: string;
}

const JournalEntryModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({ isOpen, onClose }) => {
  const { t } = useTranslation('finance');
  const [date, setDate] = useState(todayLocal());
  const [narration, setNarration] = useState('');
  const [items, setItems] = useState<JournalItem[]>([
    { id: crypto.randomUUID(), accountId: '', partyId: null, debit: 0, credit: 0, description: '' },
    { id: crypto.randomUUID(), accountId: '', partyId: null, debit: 0, credit: 0, description: '' }
  ]);
  const [control, setControl] = useState(EMPTY_CONTROL);
  const [error, setError] = useState('');
  const queryClient = useQueryClient();
  const questions = useSaveQuestions();

  const { data: accounts } = useQuery({
    queryKey: ['accounts-list'],
    queryFn: async () => {
      const response = await api.get('/coa');
      return response.data;
    },
    select: (data) => {
      const flatten = (accs: any[]): any[] =>
        accs.reduce((acc: any[], curr: any) => {
          if (!curr.isGroup) acc.push(curr);
          if (curr.children) acc.push(...flatten(curr.children));
          return acc;
        }, []);
      return flatten(data);
    }
  });

  // The accounts posting accepts from this user, from the posting rule itself; a line on a party account
  // also needs a Customer or Supplier, which this form cannot give.
  const { data: postable } = useQuery({
    queryKey: ['accounts-list', 'manual_journal'],
    queryFn: async () => (await api.get<PostableAccount[]>('/coa/flat', { params: { rule: 'manual_journal' } })).data,
    enabled: isOpen,
  });

  const { key: idempotencyKey } = useIdempotencyKey(isOpen);
  const mutation = useMutation({
    mutationFn: (data: any) => api.post('/journals', data, { idempotencyKey }),
    onSuccess: ({ data }: { data: { entryNumber?: string; warnings?: string[] } }) => {
      toast.success(t('journalEntryModal.saved', { number: data?.entryNumber ?? '' }));
      toastJournalWarnings(data);
      queryClient.invalidateQueries({ queryKey: ['journals'] });
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      setDate(todayLocal());
      setNarration('');
      setItems([
        { id: crypto.randomUUID(), accountId: '', partyId: null, debit: 0, credit: 0, description: '' },
        { id: crypto.randomUUID(), accountId: '', partyId: null, debit: 0, credit: 0, description: '' },
      ]);
      setControl(EMPTY_CONTROL);
      setError('');
      onClose();
    },
    onError: (err: any) => setError(readableMessage(err.response?.data?.error) || t('journalEntryModal.saveFailed'))
  });

  const totalDebit = items.reduce((sum, item) => sum + (Number(item.debit) || 0), 0);
  const totalCredit = items.reduce((sum, item) => sum + (Number(item.credit) || 0), 0);
  const isBalanced = toCents(totalDebit) === toCents(totalCredit) && totalDebit > 0;

  const isEmpty = totalDebit === 0 && totalCredit === 0;

  const accountOptions: PickerOption[] = useMemo(() => {
    const allowed = postable && new Map(postable.map((a) => [a.id, a]));
    return (accounts ?? []).filter((acc: Account) => acc.isActive !== false).map((acc: Account): PickerOption => {
      const option = { value: acc.id, label: `${acc.accountNumber} - ${acc.name}` };
      if (!allowed || (allowed.has(acc.id) && !allowed.get(acc.id)?.partyRole)) return option;
      return { ...option, disabled: true, hint: t(allowed.has(acc.id) ? 'journalEntryModal.partyAccount' : 'journalEntryModal.controlAccount') };
    });
  }, [accounts, postable, t]);

  const addItem = () => setItems([...items, { id: crypto.randomUUID(), accountId: '', partyId: null, debit: 0, credit: 0, description: '' }]);
  const removeItem = (index: number) => setItems(items.filter((_, i) => i !== index));
  const updateItem = (index: number, field: keyof JournalItem, value: any) => {
    const newItems = [...items];
    newItems[index] = { ...newItems[index], [field]: value };
    setItems(newItems);
  };

  const controlNeed = useControlNeed(items.map((i) => i.accountId), isOpen);
  const pending = mutation.isPending;
  const canPost = isBalanced && !!narration && controlComplete(controlNeed, control);
  const th = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground';
  // On a phone every line is a small block: account and description over debit and credit.
  const cell = 'px-3 py-2 max-sm:min-w-0 max-sm:p-0';
  const phoneLabel = 'mb-1 block text-xs text-muted-foreground sm:hidden';
  const moneyInput =
    'h-9 w-full rounded-md border border-input bg-card px-2 text-right font-mono text-base tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm';

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent size="doc" className={pinnedDialogClass}>
        <PinnedHeader>
          <DialogTitle>{t('journalEntryModal.title')}</DialogTitle>
          <DialogDescription>{t('journalEntryModal.description')}</DialogDescription>
        </PinnedHeader>

        <PinnedBody className="space-y-5">
          <div className="grid gap-4 md:grid-cols-3">
            <Field label={t('journalEntryModal.date')}>
              <DateInput value={date} onChange={setDate} />
            </Field>
            <Field label={t('journalEntryModal.narration')} required className="md:col-span-2">
              <Input
                placeholder={t('journalEntryModal.narrationPlaceholder')}
                value={narration}
                onChange={(e) => setNarration(e.target.value)}
              />
            </Field>
          </div>

          <section aria-labelledby="journal-lines-heading">
            <div className="mb-2 flex items-center justify-between">
              <h3 id="journal-lines-heading" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('journalEntryModal.lines')}
              </h3>
              <Button type="button" variant="ghost" size="sm" onClick={addItem}>
                <Plus aria-hidden /> {t('journalEntryModal.addRow')}
              </Button>
            </div>

            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable at phone width */}
            <div className="overflow-x-auto rounded-lg border border-border" role="region" aria-label={t('journalEntryModal.linesTable')} tabIndex={0}>
              <table className="w-full text-sm max-sm:block sm:min-w-[640px]">
                <thead className="max-sm:hidden">
                  <tr className="border-b border-border bg-muted/50">
                    <th scope="col" className={`${th} min-w-[220px] text-left`}>{t('journalEntryModal.columns.account')}</th>
                    <th scope="col" className={`${th} min-w-[140px] text-left`}>{t('journalEntryModal.columns.description')}</th>
                    <th scope="col" className={`${th} w-36 text-right`}>{t('journalEntryModal.columns.debit')}</th>
                    <th scope="col" className={`${th} w-36 text-right`}>{t('journalEntryModal.columns.credit')}</th>
                    <th scope="col" className="w-12"><span className="sr-only">{t('journalEntryModal.columns.actions')}</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border max-sm:block">
                  {items.map((item, index) => (
                    <tr key={item.id} className="max-sm:grid max-sm:grid-cols-2 max-sm:gap-2 max-sm:p-3">
                      <td className={`${cell} max-sm:col-span-2`}>
                        <OptionPicker
                          value={item.accountId}
                          onChange={(v) => updateItem(index, 'accountId', v)}
                          options={accountOptions}
                          searchable
                          placeholder={t('journalEntryModal.chooseAccount')}
                          aria-label={t('journalEntryModal.row.account', { n: index + 1 })}
                        />
                      </td>
                      <td className={`${cell} max-sm:col-span-2`}>
                        <Input
                          value={item.description}
                          onChange={(e) => updateItem(index, 'description', e.target.value)}
                          placeholder={narration || t('journalEntryModal.descriptionPlaceholder')}
                          aria-label={t('journalEntryModal.row.description', { n: index + 1 })}
                        />
                      </td>
                      <td className={cell}>
                        <span className={phoneLabel} aria-hidden>{t('journalEntryModal.columns.debit')}</span>
                        <RupiahField
                          value={item.debit}
                          onChange={(v) => updateItem(index, 'debit', v)}
                          className={moneyInput}
                          aria-label={t('journalEntryModal.row.debit', { n: index + 1 })}
                        />
                      </td>
                      <td className={cell}>
                        <span className={phoneLabel} aria-hidden>{t('journalEntryModal.columns.credit')}</span>
                        <RupiahField
                          value={item.credit}
                          onChange={(v) => updateItem(index, 'credit', v)}
                          className={moneyInput}
                          aria-label={t('journalEntryModal.row.credit', { n: index + 1 })}
                        />
                      </td>
                      <td className="px-2 py-2 text-center max-sm:col-span-2 max-sm:p-0 max-sm:text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-touch"
                          className="text-muted-foreground hover:text-danger-text md:size-9"
                          onClick={() => removeItem(index)}
                          aria-label={t('journalEntryModal.row.remove', { n: index + 1 })}
                        >
                          <Trash2 aria-hidden />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-3 flex flex-col justify-between gap-3 rounded-lg border border-border bg-muted/50 p-3 sm:flex-row sm:items-center">
              <div role="status">
                <p className="mb-0.5 text-xs font-medium text-muted-foreground">{t('journalEntryModal.status')}</p>
                {isEmpty ? (
                  <span className="text-sm font-semibold text-muted-foreground">{t('journalEntryModal.empty')}</span>
                ) : isBalanced ? (
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-success-text">
                    <CheckCircle2 className="size-4" aria-hidden /> {t('journalEntryModal.balanced')}
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-danger-text">
                    <AlertCircle className="size-4" aria-hidden /> {t('journalEntryModal.difference', { amount: exactRupiah(Math.abs(totalDebit - totalCredit)) })}
                  </span>
                )}
              </div>
              <div className="flex gap-6">
                <div className="text-right">
                  <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t('journalEntryModal.totalDebit')}</p>
                  <p className="font-mono text-sm font-semibold tabular-nums text-foreground">{exactRupiah(totalDebit)}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t('journalEntryModal.totalCredit')}</p>
                  <p className="font-mono text-sm font-semibold tabular-nums text-foreground">{exactRupiah(totalCredit)}</p>
                </div>
              </div>
            </div>
          </section>

          <ControlJournalFields need={controlNeed} value={control} onChange={setControl} />

          <FormError message={error} />
        </PinnedBody>

        <PinnedFooter>
          <DialogClose asChild>
            <Button type="button" variant="ghost" disabled={pending}>
              {t('journalEntryModal.cancel')}
            </Button>
          </DialogClose>
          <Button
            type="button"
            onClick={withValidDates(() => questions.ask(unusualDates([{ label: t('journalEntryModal.date'), value: date, kind: 'event' }]), () => mutation.mutate({ date, narration, items, ...controlBody(controlNeed, control) })))}
            disabled={!canPost}
            loading={pending}
          >
            {pending ? t('journalEntryModal.posting') : t('journalEntryModal.post')}
          </Button>
        </PinnedFooter>
        {questions.dialog}
      </DialogContent>
    </Dialog>
  );
};

export default JournalEntryModal;
