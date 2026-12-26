/** One bank statement line of the matching workspace: its match, the suggested book entry, and its correction in place. */
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Circle, Link2, Pencil, Trash2, Unlink } from 'lucide-react';
import { formatDate, formatRupiah } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FormNumberInput } from '@/components/ui/number-input';
import { TableCell, TableRow } from '@/components/ui/table';
import { DateInput, withValidDates } from '@/components/shared';
import { amountCents } from './reconciliationMath';
import type { LineSuggestion, ReconciliationItem } from './useReconciliationDetail';
import { discardChangesThen } from '@/lib/unsavedChanges';

export interface StatementLinePatch {
  statementAmount?: number;
  statementDesc?: string | null;
  statementDate?: string | null;
}

interface Props {
  item: ReconciliationItem;
  editable: boolean;
  suggestion?: LineSuggestion;
  busy: boolean;
  onUnmatch: () => void;
  onUseSuggestion: (ledgerEntryId: string) => void;
  onSave: (patch: StatementLinePatch) => Promise<unknown>;
  onDelete: () => void;
}

export function StatementLineRow({ item, editable, suggestion, busy, onUnmatch, onUseSuggestion, onSave, onDelete }: Props) {
  const { t } = useTranslation('finance');
  const [editing, setEditing] = useState(false);
  const label = item.statementDesc || t('reconciliationWorkspace.itemFallback');

  if (editing && editable && !item.isMatched) {
    return (
      <TableRow>
        <TableCell colSpan={4} className="bg-muted py-2">
          <LineForm item={item} busy={busy} onSave={onSave} onClose={() => setEditing(false)} />
        </TableCell>
      </TableRow>
    );
  }

  return (
    <TableRow>
      <TableCell className="py-2">
        {item.matchedEntryCancelled ? (
          <AlertTriangle className="size-4 text-warning-text" aria-label={t('reconciliationWorkspace.matchVoided')} />
        ) : item.isMatched ? (
          <CheckCircle2 className="size-4 text-success-text" aria-label={t('reconciliationWorkspace.matched')} />
        ) : (
          <Circle className="size-4 text-muted-foreground" aria-label={t('reconciliationWorkspace.notMatched')} />
        )}
      </TableCell>
      <TableCell className="max-w-40 py-2 sm:max-w-56">
        <p className="truncate text-foreground">{item.statementDesc || t('reconciliationWorkspace.noDescription')}</p>
        {item.statementDate && <p className="num text-xs text-muted-foreground">{formatDate(item.statementDate)}</p>}
        {item.matchedEntryCancelled && (
          <p className="text-xs text-warning-text">
            {t(editable ? 'reconciliationWorkspace.matchVoidedHint' : 'reconciliationWorkspace.matchVoidedNote')}
          </p>
        )}
        {editable && !item.isMatched && suggestion && (
          <Suggestion suggestion={suggestion} label={label} busy={busy} onUse={onUseSuggestion} />
        )}
      </TableCell>
      <TableCell numeric className="py-2 font-medium text-foreground">
        {formatRupiah(item.statementAmount, { symbol: false })}
      </TableCell>
      {editable && (
        <TableCell className="w-px whitespace-nowrap py-1 pl-1 pr-2 text-right">
          {item.isMatched ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onUnmatch}
              disabled={busy}
              aria-label={t('reconciliationWorkspace.unmatchLabel', { item: label })}
              className="text-danger-text hover:bg-danger-subtle"
            >
              <Unlink aria-hidden />
              <span className="hidden sm:inline">{t('reconciliationWorkspace.unmatch')}</span>
            </Button>
          ) : (
            // Stacked on a phone, so the row fits 390 px.
            <div className="flex flex-col items-end sm:flex-row sm:justify-end">
              <Button variant="ghost" size="icon-sm" onClick={() => setEditing(true)} disabled={busy} aria-label={t('reconciliationWorkspace.editItemLabel', { item: label })}>
                <Pencil aria-hidden />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onDelete}
                disabled={busy}
                aria-label={t('reconciliationWorkspace.deleteItemLabel', { item: label })}
                className="text-danger-text hover:bg-danger-subtle"
              >
                <Trash2 aria-hidden />
              </Button>
            </div>
          )}
        </TableCell>
      )}
    </TableRow>
  );
}

function Suggestion({ suggestion, label, busy, onUse }: { suggestion: LineSuggestion; label: string; busy: boolean; onUse: (ledgerEntryId: string) => void }) {
  const { t } = useTranslation('finance');
  const best = suggestion.candidates[0];
  if (!best) return <p className="text-xs text-muted-foreground">{t('reconciliationWorkspace.suggestion.none')}</p>;
  const entry = best.description || best.referenceNumber || t('reconciliationWorkspace.noDescription');
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      <p className="truncate" title={entry}>
        {t('reconciliationWorkspace.suggestion.entry', { entry })}
      </p>
      <p>
        <span className="num">{formatDate(best.date)}</span>
        {' · '}
        {best.keyakinan === 'tinggi'
          ? t('reconciliationWorkspace.suggestion.certain')
          : t('reconciliationWorkspace.suggestion.check', { count: suggestion.candidateCount })}
      </p>
      <Button
        variant="link"
        size="sm"
        onClick={() => onUse(best.ledgerEntryId)}
        disabled={busy}
        className="min-h-8"
        aria-label={t('reconciliationWorkspace.suggestion.useLabel', { item: label, entry, date: formatDate(best.date) })}
      >
        <Link2 aria-hidden />
        {t('reconciliationWorkspace.suggestion.use')}
      </Button>
    </div>
  );
}

function LineForm({ item, busy, onSave, onClose }: { item: ReconciliationItem; busy: boolean; onSave: Props['onSave']; onClose: () => void }) {
  const { t } = useTranslation('finance');
  const formId = useId();
  // The line as it was when the form opened: a reload meanwhile must not make an untouched field look edited.
  const [saved] = useState({ amount: String(item.statementAmount ?? ''), desc: item.statementDesc ?? '', date: item.statementDate?.slice(0, 10) ?? '' });
  const [form, setForm] = useState(saved);

  /** Sends the changed fields only; a refusal keeps the form open (the caller shows it). */
  const save = async () => {
    const patch: StatementLinePatch = {
      ...(amountCents(form.amount) !== amountCents(saved.amount) && { statementAmount: parseFloat(form.amount) }),
      ...(form.desc !== saved.desc && { statementDesc: form.desc || null }),
      ...(form.date !== saved.date && { statementDate: form.date || null }),
    };
    if (Object.keys(patch).length > 0) {
      const done = await onSave(patch).then(() => true, () => false);
      if (!done) return;
    }
    onClose();
  };

  return (
    <fieldset data-date-scope className="flex flex-wrap items-center gap-2">
      <legend className="sr-only">{t('reconciliationWorkspace.editItemLabel', { item: saved.desc || t('reconciliationWorkspace.itemFallback') })}</legend>
      <label htmlFor={`${formId}-date`} className="sr-only">
        {t('reconciliationWorkspace.columns.date')}
      </label>
      <DateInput id={`${formId}-date`} value={form.date} onChange={(date) => setForm((f) => ({ ...f, date }))} className="w-36 shrink-0" />
      <label htmlFor={`${formId}-amount`} className="sr-only">
        {t('reconciliationWorkspace.bank.amountRp')}
      </label>
      <FormNumberInput
        step="0.01"
        id={`${formId}-amount`}
        value={form.amount}
        onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
        className="num w-32 text-right"
      />
      <label htmlFor={`${formId}-desc`} className="sr-only">
        {t('reconciliationWorkspace.columns.description')}
      </label>
      <Input
        id={`${formId}-desc`}
        value={form.desc}
        onChange={(e) => setForm((f) => ({ ...f, desc: e.target.value }))}
        placeholder={t('reconciliationWorkspace.columns.description')}
        className="min-w-40 flex-1"
      />
      <Button variant="outline" size="sm" onClick={() => discardChangesThen(JSON.stringify(form) !== JSON.stringify(saved), onClose)}>
        {t('reconciliationWorkspace.cancel')}
      </Button>
      <Button size="sm" onClick={withValidDates(save)} loading={busy} disabled={amountCents(form.amount) === null}>
        {t('reconciliationWorkspace.save')}
      </Button>
    </fieldset>
  );
}
