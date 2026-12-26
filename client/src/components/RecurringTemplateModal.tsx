import { useState, useEffect } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '../lib/api';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DateInput, Field, LineCheckAlert } from '@/components/shared';
import { useLineCheck } from '@/hooks/useLineCheck';
import RecurringSchedulePreview from '@/components/RecurringSchedulePreview';
import { useRowKeys } from '@/hooks/useRowKeys';
import { todayLocal } from '@/lib/date';
import { toCents } from '@/lib/format';
import { PinnedBody, PinnedFooter, PinnedHeader, pinnedDialogClass } from '@/components/overlays/dialog-parts';

interface JournalLine {
  accountId: string;
  debit: number;
  credit: number;
  description: string;
}

interface RecurringTemplate {
  id: string;
  name: string;
  templateType: string;
  frequency: string;
  dayOfMonth?: number | null;
  nextRunDate: string;
  lastRunDate?: string | null;
  endDate?: string | null;
  isActive: boolean;
  templateData: any;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  editTemplate?: RecurringTemplate | null;
}

/**
 * Day of month to keep when only the next date is edited: the stored day while the new date is a due
 * day of it (the 31st on 30 June), else the day of the new date, so the schedule follows the date.
 */
const dayForNextDate = (storedDay: number, nextDate: string): number => {
  const [year, month, day] = nextDate.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day === Math.min(storedDay, lastDay) ? storedDay : day;
};

const defaultLine = (): JournalLine => ({ accountId: '', debit: 0, credit: 0, description: '' });

const RecurringTemplateModal = ({ isOpen, onClose, editTemplate }: Props) => {
  const { t } = useTranslation('finance');
  const { key: idempotencyKey } = useIdempotencyKey(isOpen);
  const queryClient = useQueryClient();

  const [name, setName] = useState('');
  const [templateType, setTemplateType] = useState('journal');
  const [frequency, setFrequency] = useState('monthly');
  const [dayOfMonth, setDayOfMonth] = useState<number | ''>('');
  const [dayTouched, setDayTouched] = useState(false);
  const [nextRunDate, setNextRunDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [narration, setNarration] = useState('');
  const [lines, setLines] = useState<JournalLine[]>([defaultLine(), defaultLine()]);
  const lineKeys = useRowKeys(lines.length);
  const [showErrors, setShowErrors] = useState(false);

  // Fetch accounts for journal type
  const { data: accountsData } = useQuery({
    queryKey: ['coa-all'],
    queryFn: async () => {
      const res = await api.get('/coa', { params: { limit: 200 } });
      return res.data.data ?? res.data;
    },
    enabled: isOpen && templateType === 'journal',
  });

  const accounts = (accountsData || []).filter((a: any) => !a.isGroup && a.isActive);

  // Reset form when modal opens/closes
  useEffect(() => {
    if (isOpen) {
      setShowErrors(false);
      setDayTouched(false);
    }
    if (isOpen && editTemplate) {
      setName(editTemplate.name);
      setTemplateType(editTemplate.templateType);
      setFrequency(editTemplate.frequency);
      setDayOfMonth(editTemplate.dayOfMonth || '');
      setNextRunDate(editTemplate.nextRunDate ? editTemplate.nextRunDate.substring(0, 10) : '');
      setEndDate(editTemplate.endDate?.substring(0, 10) ?? '');
      const td = editTemplate.templateData as any;
      setNarration(td?.narration || '');
      setLines(td?.items?.length > 0
        // Stored amounts are 2-decimal strings; the form works with numbers.
        ? td.items.map((i: JournalLine) => ({ ...i, debit: Number(i.debit) || 0, credit: Number(i.credit) || 0 }))
        : [defaultLine(), defaultLine()]);
    } else if (isOpen) {
      setName('');
      setTemplateType('journal');
      setFrequency('monthly');
      setDayOfMonth('');
      setNextRunDate('');
      setEndDate('');
      setNarration('');
      setLines([defaultLine(), defaultLine()]);
    }
  }, [isOpen, editTemplate]);

  const createMutation = useMutation({
    mutationFn: (data: any) =>
      editTemplate ? api.put(`/recurring/${editTemplate.id}`, data) : api.post('/recurring', data, { idempotencyKey }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recurring-templates'] });
      toast.success(editTemplate ? t('recurringTemplateModal.toast.updated') : t('recurringTemplateModal.toast.created'));
      onClose();
    },
    onError: (err: any) => {
      toast.error(err.response?.data?.error || t('recurringTemplateModal.toast.saveFailed'));
    },
  });

  const lineCheck = useLineCheck(lines, {
    isBlank: (l) => !l.accountId && !(l.debit > 0) && !(l.credit > 0) && !l.description?.trim(),
    missing: (l) => [!l.accountId && 'account', !(l.debit > 0 || l.credit > 0) && 'amount'],
    labels: { account: t('recurringTemplateModal.journal.accountName'), amount: t('recurringTemplateModal.journal.amountName') },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setShowErrors(true);

    if (!name.trim()) { toast.error(t('recurringTemplateModal.errors.name')); return; }
    if (!nextRunDate) { toast.error(t('recurringTemplateModal.errors.nextRun')); return; }

    let templateData: any = {};

    if (templateType === 'journal') {
      if (!narration.trim()) { toast.error(t('recurringTemplateModal.errors.narration')); return; }
      if (lineCheck.refuses()) return;
      const validLines = lineCheck.filled;
      if (validLines.length < 2) { toast.error(t('recurringTemplateModal.errors.minLines')); return; }

      const totalDebit = validLines.reduce((s, l) => s + l.debit, 0);
      const totalCredit = validLines.reduce((s, l) => s + l.credit, 0);
      if (toCents(totalDebit) !== toCents(totalCredit)) {
        toast.error(t('recurringTemplateModal.errors.unbalanced'));
        return;
      }

      // A template carries no party; send only the fields the server accepts.
      templateData = {
        narration,
        items: validLines.map(({ accountId, debit, credit, description }) => ({ accountId, debit, credit, description })),
      };
    }

    createMutation.mutate({
      name: name.trim(),
      templateType,
      frequency,
      dayOfMonth: dayOfMonth || null,
      // An untouched date is not sent back: it may be stale after a run elsewhere.
      ...(!editTemplate || nextRunDate !== editTemplate.nextRunDate?.substring(0, 10) ? { nextRunDate } : {}),
      ...(endDate !== (editTemplate?.endDate?.substring(0, 10) ?? '') && { endDate: endDate || null }),
      templateData,
    });
  };

  const changeNextRunDate = (value: string) => {
    setNextRunDate(value);
    const storedDay = editTemplate?.dayOfMonth;
    if (!value || !storedDay || dayTouched) return;
    setDayOfMonth(value === editTemplate.nextRunDate?.substring(0, 10) ? storedDay : dayForNextDate(storedDay, value));
  };

  const updateLine = (index: number, field: keyof JournalLine, value: any) => {
    setLines((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  };

  const addLine = () => setLines((prev) => [...prev, defaultLine()]);
  const removeLine = (index: number) => {
    lineKeys.splice(index, 1);
    setLines((prev) => prev.filter((_, i) => i !== index));
  };

  const pending = createMutation.isPending;
  const monthly = frequency === 'monthly' || frequency === 'quarterly';
  const req = (ok: boolean) => (showErrors && !ok ? t('recurringTemplateModal.errors.required') : undefined);

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent size="lg" className={pinnedDialogClass}>
        <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <PinnedHeader>
            <DialogTitle>{editTemplate ? t('recurringTemplateModal.title.edit') : t('recurringTemplateModal.title.create')}</DialogTitle>
            <DialogDescription>{t('recurringTemplateModal.description')}</DialogDescription>
          </PinnedHeader>

          <PinnedBody className="space-y-4">
            <Field label={t('recurringTemplateModal.name')} required error={req(!!name.trim())}>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('recurringTemplateModal.namePlaceholder')} />
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('recurringTemplateModal.type')} required>
                {(control) => (
                  <Select value={templateType} onValueChange={setTemplateType}>
                    <SelectTrigger {...control}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="journal">{t('recurringTemplateModal.types.journal')}</SelectItem>
                      <SelectItem value="sales_invoice">{t('recurringTemplateModal.types.sales_invoice')}</SelectItem>
                      <SelectItem value="purchase_invoice">{t('recurringTemplateModal.types.purchase_invoice')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label={t('recurringTemplateModal.frequency')} required>
                {(control) => (
                  <Select value={frequency} onValueChange={setFrequency}>
                    <SelectTrigger {...control}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="daily">{t('recurringTemplateModal.frequencies.daily')}</SelectItem>
                      <SelectItem value="weekly">{t('recurringTemplateModal.frequencies.weekly')}</SelectItem>
                      <SelectItem value="monthly">{t('recurringTemplateModal.frequencies.monthly')}</SelectItem>
                      <SelectItem value="quarterly">{t('recurringTemplateModal.frequencies.quarterly')}</SelectItem>
                      <SelectItem value="yearly">{t('recurringTemplateModal.frequencies.yearly')}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              {monthly && (
                <Field label={t('recurringTemplateModal.dayOfMonth')}>
                  <NumberInput
                    step={1}
                    min={1}
                    max={31}
                    value={dayOfMonth}
                    onChange={(e) => {
                      setDayTouched(true);
                      setDayOfMonth(e.target.value ? Number(e.target.value) : '');
                    }}
                    placeholder="1-31"
                    className="h-10"
                  />
                </Field>
              )}
              <Field
                label={t('recurringTemplateModal.nextRun')}
                required
                error={req(!!nextRunDate)}
                className={monthly ? undefined : 'sm:col-span-2'}
              >
                <DateInput value={nextRunDate} onChange={changeNextRunDate} min={editTemplate ? undefined : todayLocal()} />
              </Field>
            </div>

            <Field
              label={t('recurringTemplateModal.endDate')}
              hint={t('recurringTemplateModal.endDateHint')}
            >
              <DateInput
                value={endDate}
                onChange={setEndDate}
                min={nextRunDate || undefined}
              />
            </Field>

            {templateType === 'journal' && (
              <RecurringSchedulePreview
                templateId={editTemplate?.id}
                frequency={frequency}
                dayOfMonth={monthly ? dayOfMonth : ''}
                nextRunDate={nextRunDate}
                endDate={endDate}
              />
            )}

            {templateType === 'journal' && (
              <section aria-labelledby="rt-journal" className="space-y-3 border-t border-border pt-4">
                <h3 id="rt-journal" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('recurringTemplateModal.journal.title')}
                </h3>

                <Field label={t('recurringTemplateModal.journal.narration')} required error={req(!!narration.trim())}>
                  <Input
                    value={narration}
                    onChange={(e) => setNarration(e.target.value)}
                    placeholder={t('recurringTemplateModal.journal.narrationPlaceholder')}
                  />
                </Field>

                <ul className="space-y-3">
                  {lines.map((line, idx) => (
                    <li
                      key={lineKeys.keyOf(idx)}
                      className="grid grid-cols-2 items-center gap-2 rounded-lg border border-border p-2 sm:grid-cols-[minmax(0,1fr)_7rem_7rem_auto] sm:border-0 sm:p-0"
                    >
                      <div className="col-span-2 sm:col-span-1">
                        <Select
                          value={line.accountId || '__none'}
                          onValueChange={(v) => updateLine(idx, 'accountId', v === '__none' ? '' : v)}
                        >
                          <SelectTrigger aria-label={t('recurringTemplateModal.journal.account', { n: idx + 1 })}>
                            <SelectValue placeholder={t('recurringTemplateModal.journal.chooseAccount')} />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__none">{t('recurringTemplateModal.journal.chooseAccount')}</SelectItem>
                            {accounts.map((acc: any) => (
                              <SelectItem key={acc.id} value={acc.id}>
                                {acc.accountNumber} - {acc.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <NumberInput
                        step="0.01"
                        min={0}
                        value={line.debit || ''}
                        onChange={(e) => updateLine(idx, 'debit', parseFloat(e.target.value) || 0)}
                        className="h-10 text-right tabular-nums md:h-9"
                        placeholder={t('recurringTemplateModal.journal.debit')}
                        aria-label={t('recurringTemplateModal.journal.debitRow', { n: idx + 1 })}
                      />
                      <NumberInput
                        step="0.01"
                        min={0}
                        value={line.credit || ''}
                        onChange={(e) => updateLine(idx, 'credit', parseFloat(e.target.value) || 0)}
                        className="h-10 text-right tabular-nums md:h-9"
                        placeholder={t('recurringTemplateModal.journal.credit')}
                        aria-label={t('recurringTemplateModal.journal.creditRow', { n: idx + 1 })}
                      />
                      <div className="col-span-2 flex justify-end sm:col-span-1 sm:w-9">
                        {lines.length > 2 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-touch"
                            className="text-danger-text md:size-9"
                            onClick={() => removeLine(idx)}
                            aria-label={t('recurringTemplateModal.journal.removeRow', { n: idx + 1 })}
                          >
                            <Trash2 aria-hidden />
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
                <Button type="button" variant="ghost" size="sm" onClick={addLine}>
                  <Plus aria-hidden /> {t('recurringTemplateModal.journal.addRow')}
                </Button>
                <LineCheckAlert messages={lineCheck.messages} />
              </section>
            )}

            {templateType !== 'journal' && (
              <p role="note" className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
                {t('recurringTemplateModal.invoiceNote')}
              </p>
            )}
          </PinnedBody>

          <PinnedFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={pending}>
                {t('recurringTemplateModal.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" loading={pending}>
              {pending ? t('recurringTemplateModal.saving') : editTemplate ? t('recurringTemplateModal.saveChanges') : t('recurringTemplateModal.create')}
            </Button>
          </PinnedFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default RecurringTemplateModal;
