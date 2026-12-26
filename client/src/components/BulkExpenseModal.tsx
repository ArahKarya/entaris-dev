import { useState, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, AlertCircle, CheckCircle2, Plus, Trash2, Paperclip, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '../lib/api';
import { exactRupiah } from '@/lib/format';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { DialogClose } from '@/components/ui/dialog';
import { DateInput, Field, LineCheckAlert, withValidDates } from '@/components/shared';
import { cn } from '@/lib/utils';
import { FormDialog } from './purchase-cash/FormDialog';
import { OptionPicker } from './purchase-cash/OptionPicker';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { RupiahField } from './purchase-cash/RupiahField';
import { pickAttachments, uploadAttachments } from '../lib/attachments';
import type { PickerOption as SelectOption } from './purchase-cash/OptionPicker';
import { todayLocal } from '@/lib/date';
import { toastJournalWarnings } from '@/lib/journalWarnings';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { useLineCheck } from '@/hooks/useLineCheck';
import { NO_CASH_ACCOUNTS, useCashAccounts } from '@/hooks/useCashAccounts';
import { subKey } from '@/lib/idempotency';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

type RowStatus = 'pending' | 'saving' | 'uploading' | 'done' | 'error';

interface ExpenseRow {
  tempId: string;
  debitAccountId: string;
  description: string;
  partyId: string;
  /** Name of the chosen party; it goes into the narration, never on the expense line. */
  partyName: string;
  amount: number | '';
  files: File[];
  status: RowStatus;
  savedJournalId?: string;
  error?: string;
}

/** Debit-side account types, in display order (labels come from bulkExpenseModal.accountType). */
const ACCOUNT_TYPE_ORDER = ['EXPENSE', 'LIABILITY', 'ASSET', 'EQUITY', 'REVENUE'] as const;

const genTempId = () => Math.random().toString(36).slice(2, 10);

const makeEmptyRow = (): ExpenseRow => ({
  tempId: genTempId(),
  debitAccountId: '',
  description: '',
  partyId: '',
  partyName: '',
  amount: '',
  files: [],
  status: 'pending',
});

const makeBatchNote = (d: string): string => {
  const dt = new Date(d || new Date().toISOString());
  const pad = (n: number) => String(n).padStart(2, '0');
  return `BATCH-${dt.getFullYear()}${pad(dt.getMonth() + 1)}${pad(dt.getDate())}-${pad(new Date().getHours())}${pad(new Date().getMinutes())}`;
};

interface RowPartyPickerProps {
  id: string;
  value: string;
  onChange: (value: string, name: string) => void;
  placeholder: string;
  emptyLabel: string;
  disabled?: boolean;
}

/** Per-row party picker: each row searches the server on its own. */
function RowPartyPicker({ value, onChange, ...rest }: RowPartyPickerProps) {
  const { pickerProps, parties, selectedParty } = usePartyPicker({ selectedId: value || null });
  const nameOf = (id: string) => (id === selectedParty?.id ? selectedParty.name : parties.find((p) => p.id === id)?.name) ?? '';
  return <OptionPicker {...pickerProps} value={value} onChange={(v: string) => onChange(v, v ? nameOf(v) : '')} {...rest} />;
}

const BulkExpenseModal = ({ isOpen, onClose }: Props) => {
  const { t } = useTranslation('finance');
  const today = todayLocal();
  const [date, setDate] = useState(today);
  const [cashAccountId, setCashAccountId] = useState('');
  const [batchNote, setBatchNote] = useState(() => makeBatchNote(today));
  const [rows, setRows] = useState<ExpenseRow[]>([makeEmptyRow()]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hasSubmitted, setHasSubmitted] = useState(false);
  const queryClient = useQueryClient();
  const questions = useSaveQuestions();
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    if (isOpen) {
      setDate(todayLocal());
      setCashAccountId('');
      setBatchNote(makeBatchNote(todayLocal()));
      setRows([makeEmptyRow()]);
      setIsSubmitting(false);
      setHasSubmitted(false);
    }
  }, [isOpen]);

  const { data: allAccounts } = useQuery({
    queryKey: ['all-accounts-flat'],
    queryFn: async () => {
      const res = await api.get('/coa/flat');
      const all: any[] = res.data.data ?? res.data;
      return all.filter((a: any) => !a.isGroup);
    },
    enabled: isOpen,
  });


  // Cash/Bank accounts (credit side, where the money comes from): mapped to Kas & Bank by id (E2-R19).
  const { data: cashAccounts = NO_CASH_ACCOUNTS } = useCashAccounts(isOpen);
  const cashIds = useMemo(() => new Set(cashAccounts.map((a) => a.id)), [cashAccounts]);

  const debitOptions = useMemo((): SelectOption[] => {
    if (!allAccounts) return [];
    const debitCandidates = allAccounts.filter(
      (a: any) => !cashIds.has(a.id),
    );
    const groups: Record<string, any[]> = {};
    for (const acc of debitCandidates) {
      const type = acc.accountType as string;
      if (!groups[type]) groups[type] = [];
      groups[type].push(acc);
    }
    return ACCOUNT_TYPE_ORDER
      .filter((type) => groups[type]?.length)
      .flatMap((type) =>
        groups[type].map((a: any) => ({
          value: a.id,
          label: `${a.accountNumber} · ${a.name}`,
          group: t(`bulkExpenseModal.accountType.${type}`),
        }))
      );
  }, [allAccounts, cashIds, t]);

  const cashOptions = useMemo((): SelectOption[] =>
    cashAccounts.map((a: any) => ({ value: a.id, label: `${a.accountNumber} · ${a.name}` })),
    [cashAccounts],
  );


  const updateRow = (tempId: string, patch: Partial<ExpenseRow>) => {
    setRows((prev) => prev.map((r) => (r.tempId === tempId ? { ...r, ...patch } : r)));
  };

  const addRow = () => setRows((prev) => [...prev, makeEmptyRow()]);

  const removeRow = (tempId: string) => {
    setRows((prev) => (prev.length === 1 ? prev : prev.filter((r) => r.tempId !== tempId)));
  };

  const handleFiles = (tempId: string, fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const { accepted, problems } = pickAttachments(Array.from(fileList));
    if (problems.length > 0) toast.error(problems.join(' '));
    if (accepted.length > 0) updateRow(tempId, { files: accepted });
  };

  const isRowValid = (r: ExpenseRow): boolean => {
    return !!r.debitAccountId && Number(r.amount) > 0 && r.description.trim().length > 0;
  };

  const lineCheck = useLineCheck(rows, {
    isBlank: (r) => !r.debitAccountId && !(Number(r.amount) > 0) && !r.description.trim() && !r.partyId && r.files.length === 0,
    missing: (r) => [!r.debitAccountId && 'account', !r.description.trim() && 'description', !(Number(r.amount) > 0) && 'amount'],
    labels: {
      account: t('bulkExpenseModal.columns.debitAccount'), description: t('bulkExpenseModal.columns.description'), amount: t('bulkExpenseModal.columns.amount'),
    },
  });
  const validRows = rows.filter(isRowValid);
  const total = validRows.reduce((sum, r) => sum + Number(r.amount || 0), 0);

  const canSubmit =
    !!date &&
    !!cashAccountId &&
    !isSubmitting &&
    lineCheck.filled.some((r) => r.status !== 'done');

  const { key: idempotencyKey } = useIdempotencyKey(isOpen);
  const submitRow = async (row: ExpenseRow): Promise<ExpenseRow> => {
    try {
      let savedJournalId = row.savedJournalId;

      // Only POST new journal if not already saved (retry-safe: prevents duplicate JE)
      if (!savedJournalId) {
        const debitAcc = allAccounts?.find((a: any) => a.id === row.debitAccountId);
        const cashAcc = cashAccounts.find((a: any) => a.id === cashAccountId);
        const debitLabel = debitAcc ? `${debitAcc.accountNumber} ${debitAcc.name}` : '';
        const cashLabel = cashAcc ? `${cashAcc.accountNumber} ${cashAcc.name}` : '';
        const amount = Number(row.amount) || 0;
        // A party rides on the debit line only when that account carries one (partyRole from
        // /coa/flat: receivable, payable, deposit); on an expense line it goes into the text
        // instead (owner decision #6, E2-R4).
        const partyOnLine = !!row.partyId && !!debitAcc?.partyRole;
        const partyPart = row.partyId && row.partyName && !partyOnLine ? ` - ${t('bulkExpenseModal.partyValue', { name: row.partyName })}` : '';
        const description = `${row.description}${partyPart}`;
        const narration = `[${batchNote}] ${description} (${t('bulkExpenseModal.narration', { debit: debitLabel, cash: cashLabel })})`;

        const res = await api.post('/journals', {
          date,
          narration,
          items: [
            {
              accountId: row.debitAccountId,
              ...(partyOnLine ? { partyId: row.partyId } : {}),
              debit: amount,
              credit: 0,
              description,
            },
            {
              accountId: cashAccountId,
              debit: 0,
              credit: amount,
              description,
            },
          ],
        }, { idempotencyKey: subKey(idempotencyKey, row.tempId) }); // one journal, so one key, per row
        savedJournalId = res.data?.id;
        if (!savedJournalId) {
          return { ...row, status: 'error', error: t('bulkExpenseModal.errors.noJournalId') };
        }
        toastJournalWarnings(res.data);
      }

      if (row.files.length > 0) {
        try {
          await uploadAttachments('journal', savedJournalId, row.files);
        } catch (uploadErr: any) {
          return {
            ...row,
            status: 'error',
            savedJournalId,
            error: t('bulkExpenseModal.errors.uploadFailed', { reason: uploadErr.response?.data?.error ?? t('bulkExpenseModal.errors.uploadError') }),
          };
        }
      }

      return { ...row, status: 'done', savedJournalId, error: undefined };
    } catch (err: any) {
      return {
        ...row,
        status: 'error',
        error: err.response?.data?.error ?? t('bulkExpenseModal.errors.saveFailed'),
      };
    }
  };

  const handleSubmit = () => {
    if (!canSubmit || lineCheck.refuses()) return;
    // A retry keeps the date of the journals already saved, so it is not asked about again.
    questions.ask(headerLocked ? [] : unusualDates([{ label: t('bulkExpenseModal.date'), value: date, kind: 'event' }]), () => void saveRows());
  };

  const saveRows = async () => {
    setIsSubmitting(true);
    setHasSubmitted(true);

    const toProcess = lineCheck.filled.filter((r) => r.status !== 'done');

    // Mark all as saving
    setRows((prev) =>
      prev.map((r) => (toProcess.some((tp) => tp.tempId === r.tempId) ? { ...r, status: 'saving', error: undefined } : r)),
    );

    // Sequential submit for clean JV numbering
    for (const row of toProcess) {
      const latest = rows.find((r) => r.tempId === row.tempId) ?? row;
      const result = await submitRow({ ...latest, status: 'saving' });
      setRows((prev) => prev.map((r) => (r.tempId === row.tempId ? result : r)));
    }

    setIsSubmitting(false);
    queryClient.invalidateQueries({ queryKey: ['payments'] });
    queryClient.invalidateQueries({ queryKey: ['cash-journals'] });
    queryClient.invalidateQueries({ queryKey: ['journals'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
    queryClient.invalidateQueries({ queryKey: ['coa'] });
    queryClient.invalidateQueries({ queryKey: ['parties'] });
  };

  const retryRow = async (tempId: string) => {
    const row = rows.find((r) => r.tempId === tempId);
    if (!row || !isRowValid(row)) {
      lineCheck.refuses();
      return;
    }
    setIsSubmitting(true);
    setRows((prev) => prev.map((r) => (r.tempId === tempId ? { ...r, status: 'saving', error: undefined } : r)));
    const result = await submitRow({ ...row, status: 'saving' });
    setRows((prev) => prev.map((r) => (r.tempId === tempId ? result : r)));
    setIsSubmitting(false);
  };

  const doneCount = rows.filter((r) => r.status === 'done').length;
  const errorCount = rows.filter((r) => r.status === 'error').length;
  const allDone = hasSubmitted && !isSubmitting && doneCount > 0 && lineCheck.filled.every((r) => r.status === 'done');
  // The saved journals have this date and cash account; while none is saved, a wrong date can be corrected.
  const headerLocked = isSubmitting || rows.some((r) => !!r.savedJournalId);
  const rowLabel = 'text-xs font-medium text-muted-foreground md:sr-only';

  const footer = (
    <div className="flex w-full flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm" role="status">
        <div>
          <span className="text-muted-foreground">{t('bulkExpenseModal.footer.validRows')} </span>
          <span className="num font-semibold text-foreground">{validRows.length}</span>
        </div>
        <div>
          <span className="text-muted-foreground">{t('bulkExpenseModal.footer.total')} </span>
          <span className="num font-bold text-foreground">{exactRupiah(total)}</span>
        </div>
        {hasSubmitted && (
          <>
            {doneCount > 0 && <span className="font-semibold text-success-text">{t('bulkExpenseModal.footer.done', { count: doneCount })}</span>}
            {errorCount > 0 && <span className="font-semibold text-danger-text">{t('bulkExpenseModal.footer.failed', { count: errorCount })}</span>}
          </>
        )}
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        {allDone ? (
          <DialogClose asChild>
            <Button className="h-11 sm:h-9">
              {t('bulkExpenseModal.footer.finish')}
            </Button>
          </DialogClose>
        ) : (
          <>
            <DialogClose asChild>
              <Button variant="outline" className="h-11 sm:h-9" disabled={isSubmitting}>
                {hasSubmitted ? t('bulkExpenseModal.footer.close') : t('bulkExpenseModal.footer.cancel')}
              </Button>
            </DialogClose>
            <Button className="h-11 sm:h-9" onClick={withValidDates(handleSubmit)} disabled={!canSubmit} loading={isSubmitting}>
              {isSubmitting ? t('bulkExpenseModal.footer.saving') : t('bulkExpenseModal.footer.saveAll', { count: validRows.filter((r) => r.status !== 'done').length })}
            </Button>
          </>
        )}
      </div>
    </div>
  );

  return (
    <FormDialog
      open={isOpen}
      onClose={onClose}
      title={t('bulkExpenseModal.title')}
      description={t('bulkExpenseModal.description')}
      size="doc"
      className="lg:max-w-5xl"
      busy={isSubmitting}
      saved={allDone}
      footer={footer}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label={t('bulkExpenseModal.date')}>
          <DateInput value={date} onChange={setDate} disabled={headerLocked} />
        </Field>
        <Field label={t('bulkExpenseModal.cashSource')}>
          <OptionPicker
            options={cashOptions}
            value={cashAccountId}
            onChange={setCashAccountId}
            placeholder={t('bulkExpenseModal.cashPlaceholder')}
            disabled={headerLocked}
          />
        </Field>
        <Field label={t('bulkExpenseModal.batchNote')}>
          <Input
            value={batchNote}
            onChange={(e) => setBatchNote(e.target.value)}
            disabled={headerLocked}
            className="font-mono"
          />
        </Field>
      </div>

      <div className="space-y-2">
        <div className="hidden grid-cols-12 gap-2 px-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground md:grid" aria-hidden>
          <div className="col-span-3">{t('bulkExpenseModal.columns.debitAccount')}</div>
          <div className="col-span-3">{t('bulkExpenseModal.columns.description')}</div>
          <div className="col-span-2">{t('bulkExpenseModal.columns.party')}</div>
          <div className="col-span-2 text-right">{t('bulkExpenseModal.columns.amount')}</div>
          <div className="col-span-1 text-center">{t('bulkExpenseModal.columns.attachment')}</div>
          <div className="col-span-1" />
        </div>

        {rows.map((row, idx) => {
          const locked = row.status === 'done' || row.status === 'saving' || row.status === 'uploading';
          const n = idx + 1;
          return (
            <div
              key={row.tempId}
              role="group"
              aria-label={t('bulkExpenseModal.row.label', { n })}
              className={cn(
                'grid grid-cols-1 items-start gap-2 rounded-lg border p-2 md:grid-cols-12',
                row.status === 'done' && 'border-success/40 bg-success-subtle',
                row.status === 'error' && 'border-danger/40 bg-danger-subtle',
                row.status !== 'done' && row.status !== 'error' && 'border-border bg-card',
              )}
            >
              <div className="flex flex-col gap-1 md:col-span-3">
                <label htmlFor={`bx-debit-${row.tempId}`} className={rowLabel}>{t('bulkExpenseModal.columns.debitAccount')}</label>
                <OptionPicker
                  id={`bx-debit-${row.tempId}`}
                  options={debitOptions}
                  value={row.debitAccountId}
                  onChange={(v) => updateRow(row.tempId, { debitAccountId: v })}
                  placeholder={t('bulkExpenseModal.row.accountPlaceholder')}
                  aria-invalid={lineCheck.isMissing(idx, 'account') || undefined}
                  disabled={locked}
                />
              </div>
              <div className="flex flex-col gap-1 md:col-span-3">
                <label htmlFor={`bx-desc-${row.tempId}`} className={rowLabel}>{t('bulkExpenseModal.columns.description')}</label>
                <Input
                  id={`bx-desc-${row.tempId}`}
                  value={row.description}
                  onChange={(e) => updateRow(row.tempId, { description: e.target.value })}
                  disabled={locked}
                  placeholder={t('bulkExpenseModal.row.descriptionPlaceholder', { n })}
                  aria-invalid={lineCheck.isMissing(idx, 'description') || undefined}
                />
              </div>
              <div className="flex flex-col gap-1 md:col-span-2">
                <label htmlFor={`bx-party-${row.tempId}`} className={rowLabel}>{t('bulkExpenseModal.columns.party')}</label>
                <RowPartyPicker
                  id={`bx-party-${row.tempId}`}
                  value={row.partyId}
                  onChange={(v, name) => updateRow(row.tempId, { partyId: v, partyName: name })}
                  placeholder={t('bulkExpenseModal.row.noParty')}
                  emptyLabel={t('bulkExpenseModal.row.noParty')}
                  disabled={locked}
                />
              </div>
              <div className="flex flex-col gap-1 md:col-span-2">
                <label htmlFor={`bx-amt-${row.tempId}`} className={rowLabel}>{t('bulkExpenseModal.row.amount')}</label>
                <RupiahField
                  id={`bx-amt-${row.tempId}`}
                  value={typeof row.amount === 'number' ? row.amount : 0}
                  onChange={(v) => updateRow(row.tempId, { amount: v === 0 ? '' : v })}
                  aria-invalid={lineCheck.isMissing(idx, 'amount') || undefined}
                  disabled={locked}
                />
              </div>
              <div className="flex items-center gap-2 md:col-span-2 md:justify-between">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn('h-11 flex-1 md:h-9', row.files.length > 0 && 'border-primary text-primary')}
                  onClick={() => fileInputRefs.current[row.tempId]?.click()}
                  disabled={locked}
                  aria-label={
                    row.files.length > 0
                      ? t('bulkExpenseModal.row.attachments', { n, files: row.files.map((f) => f.name).join(', ') })
                      : t('bulkExpenseModal.row.upload', { n })
                  }
                  title={row.files.length > 0 ? row.files.map((f) => f.name).join(', ') : t('bulkExpenseModal.row.uploadTitle')}
                >
                  <Paperclip aria-hidden />
                  {row.files.length > 0 && <span className="font-semibold">{row.files.length}</span>}
                </Button>
                <input
                  ref={(el) => {
                    fileInputRefs.current[row.tempId] = el;
                  }}
                  type="file"
                  accept=".jpg,.jpeg,.png,.webp,.pdf"
                  multiple
                  className="hidden"
                  aria-label={t('bulkExpenseModal.row.fileInput', { n })}
                  tabIndex={-1}
                  onChange={(e) => {
                    handleFiles(row.tempId, e.target.files);
                    e.target.value = '';
                  }}
                />
                <div className="flex items-center justify-end gap-1">
                  {row.status === 'saving' && (
                    <>
                      <Loader2 className="size-4 animate-spin text-primary" aria-hidden />
                      <span className="sr-only">{t('bulkExpenseModal.row.saving', { n })}</span>
                    </>
                  )}
                  {row.status === 'done' && (
                    <>
                      <CheckCircle2 className="size-4 text-success-text" aria-hidden />
                      <span className="sr-only">{t('bulkExpenseModal.row.saved', { n })}</span>
                    </>
                  )}
                  {row.status === 'error' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-touch"
                      className="text-danger-text md:size-9"
                      onClick={() => retryRow(row.tempId)}
                      aria-label={t('bulkExpenseModal.row.retry', { n })}
                    >
                      <RotateCw aria-hidden />
                    </Button>
                  )}
                  {!locked && rows.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-touch"
                      className="text-muted-foreground hover:text-danger-text md:size-9"
                      onClick={() => removeRow(row.tempId)}
                      aria-label={t('bulkExpenseModal.row.remove', { n })}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  )}
                </div>
              </div>
              {row.error && (
                <div role="alert" className="flex items-start gap-1 px-1 text-xs text-danger-text md:col-span-12">
                  <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
                  <span>{row.error}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <Button type="button" variant="outline" size="sm" className="h-11 border-dashed sm:h-8" onClick={addRow} disabled={isSubmitting}>
        <Plus aria-hidden /> {t('bulkExpenseModal.addRow')}
      </Button>
      <LineCheckAlert messages={lineCheck.messages} />
      {questions.dialog}
    </FormDialog>
  );
};

export default BulkExpenseModal;
