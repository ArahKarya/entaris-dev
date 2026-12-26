/**
 * Editable review table of a Draft Buku Kas. Rows arrive with the user's pending edits
 * already applied (see cash-book.withEdit); every change goes up through onEdit. The table
 * sits in a focusable scroll region so it stays usable at 390px. "Ragu" (doubtful) and
 * "Duplikat?" are text + icon markers, never colour alone; the reason is expandable. A row that
 * matches the general ledger (E7-R8) names the JV / Payment and offers "Bukan duplikat", which posting needs.
 */
import { memo, useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, BookCheck, ChevronDown, ChevronRight, Copy, Paperclip } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ComboboxFilter, DateInput, type ComboboxOption } from '@/components/shared';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { formatDate, formatNumber } from '@/lib/format';
import type { UnreadableNumber } from '@/components/ui/number-input';
import type { UnreadableRows } from '@/hooks/useUnreadableRows';
import { cn } from '@/lib/utils';
import { AdvanceEmployeeCell } from './AdvanceEmployeeCell';
import { AmountInput } from './AmountInput';
import { TXN_LABEL, awaitsLedgerAck, similarPostedOf, confidencePercent, isAdvanceType, rowAccountOptions, typesFor, type DraftRow, type RowEdit, type TxnType } from './cash-book';

/** The row being confirmed and the ledger ref shown on it; the server refuses the confirmation if the match changed. */
export interface LedgerAckRequest {
  rowId: string;
  duplicateRef: string;
}

/** "Bukan duplikat" for ledger matches: `onAck` is null while there are unsaved edits; `busyId` is the row being confirmed. */
export interface LedgerAckProps {
  onAck: ((request: LedgerAckRequest) => void) | null;
  busyId: string | null;
}

/** Employee of the advance rows (E8-R11). */
export interface AdvanceProps {
  /** Per terima_kasbon row, what the other rows of the draft add to the remaining advance (advancesInDraft). */
  inDraft: ReadonlyMap<string, number>;
  /** Changes the employee of a posted row; null without doc.cancel. */
  onAssign: ((row: DraftRow) => void) | null;
}

/** Files on the rows. */
export interface AttachmentProps {
  counts: ReadonlyMap<string, number>;
  onOpen: (row: DraftRow) => void;
}

interface TableProps {
  rows: readonly DraftRow[];
  editable: boolean;
  options: ComboboxOption[];
  /** Both account lists are loaded, so an account missing from `options` is a refused one. */
  optionsReady: boolean;
  selected: ReadonlySet<string>;
  allSelected: boolean;
  onSelect: (id: string, checked: boolean) => void;
  onSelectAll: (checked: boolean) => void;
  onEdit: (id: string, change: RowEdit) => void;
  /** Amounts that cannot be read, kept by the page (useUnreadableRows). */
  unreadable: UnreadableRows;
  onUnreadable: (id: string, number: UnreadableNumber | null) => void;
  /** A row date that is not a date, with its text; null once it is one. */
  onInvalidDate: (id: string, text: string | null) => void;
  ledgerAck: LedgerAckProps;
  advances: AdvanceProps;
  attachments: AttachmentProps;
}

interface RowProps {
  row: DraftRow;
  editable: boolean;
  options: ComboboxOption[];
  optionsReady: boolean;
  selected: boolean;
  expanded: boolean;
  onSelect: (id: string, checked: boolean) => void;
  onToggle: (id: string) => void;
  onEdit: (id: string, change: RowEdit) => void;
  unreadable: UnreadableNumber | undefined;
  onUnreadable: (id: string, number: UnreadableNumber | null) => void;
  onInvalidDate: (id: string, text: string | null) => void;
  ledgerAck: LedgerAckProps;
  inDraft: number;
  onAssign: AdvanceProps['onAssign'];
  files: number;
  onOpenFiles: AttachmentProps['onOpen'];
}

const TH = 'px-2 py-2 text-left font-medium whitespace-nowrap';

function LedgerDuplicate({ row, canEdit, ledgerAck }: { row: DraftRow; canEdit: boolean; ledgerAck: LedgerAckProps }) {
  const { t } = useTranslation('finance');
  if (!row.duplicateRef || row.journalEntryId) return null;
  const ref = row.duplicateRef;
  if (row.duplicateAckAt) {
    return (
      <span className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
        <BookCheck className="size-3" aria-hidden />
        <span className="num">{ref}</span>: {t('reviewTable.ledgerDuplicate.confirmed', { name: row.duplicateAckByName ?? '—' })}
      </span>
    );
  }
  return (
    <>
      <span className="inline-flex items-center gap-1 rounded-sm bg-danger-subtle px-1.5 py-0.5 font-medium text-danger-text">
        <AlertTriangle className="size-3" aria-hidden />
        {t('reviewTable.ledgerDuplicate.badge', { ref })}
      </span>
      {canEdit && awaitsLedgerAck(row) && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          aria-label={t('reviewTable.ledgerDuplicate.confirmLabel', { n: row.idx, ref })}
          title={ledgerAck.onAck ? undefined : t('reviewTable.ledgerDuplicate.saveFirst')}
          disabled={!ledgerAck.onAck || ledgerAck.busyId !== null}
          onClick={() => ledgerAck.onAck?.({ rowId: row.id, duplicateRef: ref })}
        >
          {t('reviewTable.ledgerDuplicate.confirm')}
        </Button>
      )}
    </>
  );
}

const ReviewRow = memo(function ReviewRow({ row, editable, options, optionsReady, selected, expanded, onSelect, onToggle, onEdit, unreadable, onUnreadable, onInvalidDate, ledgerAck, inDraft, onAssign, files, onOpenFiles }: RowProps) {
  const { t } = useTranslation('finance');
  const locked = !!row.journalEntryId;
  const canEdit = editable && !locked;
  const n = row.idx;
  const advance = isAdvanceType(row.txnType);
  const similar = similarPostedOf(row);
  const reasonId = `reason-${row.id}`;
  const dim = row.skip && !locked;
  const refusedHint = t('reviewTable.accountRefused');
  const account = useMemo(
    () => rowAccountOptions(options, row, optionsReady, refusedHint),
    [options, row, optionsReady, refusedHint],
  );

  const amountCell = (side: 'masuk' | 'keluar') =>
    row.direction !== side ? (
      <span className="text-muted-foreground" aria-label={t('reviewTable.empty')}>—</span>
    ) : canEdit ? (
      <AmountInput aria-label={t('reviewTable.row.amount', { side: t(`reviewTable.side.${side}`), n })} className="min-w-24" value={row.amount} onChange={(amount) => onEdit(row.id, { amount })} unreadable={unreadable} onUnreadable={(number) => onUnreadable(row.id, number)} />
    ) : (
      <span className="num font-medium text-foreground">{formatNumber(row.amount, { maxDecimals: 2 })}</span>
    );

  return (
    <>
      <tr className={cn('align-top', row.needsReview && !row.skip && !locked && 'bg-warning-subtle/40', dim && 'text-muted-foreground', row.error && 'bg-danger-subtle/40')} data-row={row.idx}>
        <td className="w-8 px-2 py-2">
          {canEdit && <Checkbox aria-label={t('reviewTable.row.select', { n })} checked={selected} onCheckedChange={(c) => onSelect(row.id, c === true)} />}
        </td>
        <th scope="row" className="num px-2 py-2 text-left font-normal text-muted-foreground">{n}</th>
        <td className="px-2 py-2">
          {canEdit ? (
            <DateInput aria-label={t('reviewTable.row.date', { n })} className="w-36" value={row.rowDate} onChange={(day) => day && onEdit(row.id, { date: day })} onInvalid={(text) => onInvalidDate(row.id, text)} />
          ) : (
            <span className="num whitespace-nowrap">{formatDate(row.rowDate)}</span>
          )}
        </td>
        <td className="min-w-48 px-2 py-2">
          {canEdit ? (
            <Input aria-label={t('reviewTable.row.description', { n })} value={row.description} maxLength={500} onChange={(e) => onEdit(row.id, { description: e.target.value })} />
          ) : (
            <span className={cn('break-words', dim && 'line-through')}>{row.description}</span>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            {row.isDuplicate && (
              <span className="inline-flex items-center gap-1 rounded-sm bg-warning-subtle px-1.5 py-0.5 font-medium text-warning-text">
                <Copy className="size-3" aria-hidden />
                {row.duplicateOf ? t('reviewTable.duplicateOf', { number: row.duplicateOf }) : t('reviewTable.duplicate')}
              </span>
            )}
            {similar && (
              <span className="inline-flex items-center gap-1 rounded-sm bg-warning-subtle px-1.5 py-0.5 font-medium text-warning-text">
                <Copy className="size-3" aria-hidden />
                {t('reviewTable.similarPosted', { ref: similar })}
              </span>
            )}
            <LedgerDuplicate row={row} canEdit={canEdit} ledgerAck={ledgerAck} />
            {locked && row.journalNumber && (
              <Link to={`/gl?q=${encodeURIComponent(row.journalNumber)}`} className="num font-medium text-primary underline-offset-2 hover:underline">
                {row.journalNumber}
              </Link>
            )}
            {(canEdit || files > 0) && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-1.5 text-xs"
                aria-label={t('reviewTable.attachments.open', { n, count: files })}
                onClick={() => onOpenFiles(row)}
              >
                <Paperclip className="size-3" aria-hidden />
                {files > 0 ? <span className="num">{files}</span> : t('reviewTable.attachments.add')}
              </Button>
            )}
            {row.error && <span className="font-medium text-danger-text">{t('reviewTable.failed', { error: row.error })}</span>}
          </div>
        </td>
        <td className="px-2 py-2 text-right">{amountCell('masuk')}</td>
        <td className="px-2 py-2 text-right">{amountCell('keluar')}</td>
        <td className="px-2 py-2">
          {canEdit ? (
            <Select value={row.txnType} onValueChange={(v) => onEdit(row.id, { txnType: v as TxnType })}>
              <SelectTrigger className="w-40" aria-label={t('reviewTable.row.type', { n })}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {typesFor(row.direction).map((type) => (
                  <SelectItem key={type} value={type}>{TXN_LABEL[type]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="whitespace-nowrap">{TXN_LABEL[row.txnType]}</span>
          )}
        </td>
        <td className="min-w-52 px-2 py-2">
          {canEdit && !advance ? (
            <>
              <ComboboxFilter
                label={t('reviewTable.row.account', { n })}
                value={row.accountId ?? ''}
                onChange={(v) => onEdit(row.id, { accountId: v || null })}
                options={account.options}
                allLabel={t('reviewTable.chooseAccount')}
                searchPlaceholder={t('reviewTable.accountSearch')}
              />
              {account.refused && (
                <span className="mt-1 inline-flex items-center gap-1 rounded-sm bg-danger-subtle px-1.5 py-0.5 text-xs font-medium text-danger-text">
                  <AlertTriangle className="size-3" aria-hidden />
                  {refusedHint}
                </span>
              )}
            </>
          ) : (
            <span className={cn(!row.accountLabel && 'text-danger-text font-medium')}>{row.accountLabel ?? t('reviewTable.notChosen')}</span>
          )}
          {advance && <AdvanceEmployeeCell row={row} canEdit={canEdit} inDraft={inDraft} onEdit={onEdit} onAssign={onAssign} />}
        </td>
        <td className="px-2 py-2">
          <div className="flex flex-col items-start gap-1">
            <span className="num text-xs text-muted-foreground">{confidencePercent(row.confidence)}</span>
            {row.needsReview && !locked && (
              <span title={row.reason ?? undefined} className="inline-flex items-center gap-1 rounded-sm bg-warning-subtle px-1.5 py-0.5 text-xs font-medium text-warning-text">
                <AlertTriangle className="size-3" aria-hidden />
                {t('reviewTable.doubtful')}
              </span>
            )}
            {row.reason && (
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={reasonId}
                onClick={() => onToggle(row.id)}
                className="inline-flex items-center gap-0.5 rounded-sm text-xs text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {expanded ? <ChevronDown className="size-3" aria-hidden /> : <ChevronRight className="size-3" aria-hidden />}
                {t('reviewTable.reason')}<span className="sr-only"> {t('reviewTable.reasonRow', { n })}</span>
              </button>
            )}
          </div>
        </td>
        <td className="w-14 px-2 py-2 text-center">
          {canEdit ? (
            <Checkbox aria-label={t('reviewTable.row.skip', { n })} checked={row.skip} onCheckedChange={(c) => onEdit(row.id, { skip: c === true })} />
          ) : (
            <span className="text-xs text-muted-foreground">{locked ? t('reviewTable.posted') : row.skip ? t('reviewTable.skipped') : ''}</span>
          )}
        </td>
      </tr>
      {expanded && row.reason && (
        <tr id={reasonId} className="bg-muted/40">
          <td colSpan={10} className="py-2 pl-12 pr-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{t('reviewTable.reasonLabel')}</span> {row.reason}
          </td>
        </tr>
      )}
    </>
  );
});

export function ReviewTable({ rows, editable, options, optionsReady, selected, allSelected, onSelect, onSelectAll, onEdit, unreadable, onUnreadable, onInvalidDate, ledgerAck, advances, attachments }: TableProps) {
  const { t } = useTranslation('finance');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard reachable
    <div role="region" tabIndex={0} aria-label={t('reviewTable.region')} className="relative overflow-x-auto rounded-lg border border-border bg-card">
      <table className="w-full min-w-[66rem] text-sm">
        <caption className="sr-only">{t('reviewTable.caption')}</caption>
        <thead>
          <tr className="border-b border-border bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
            <th scope="col" className="w-8 px-2 py-2">
              <span className="sr-only">{t('reviewTable.columns.select')}</span>
              {editable && <Checkbox aria-label={t('reviewTable.selectAll')} checked={allSelected} onCheckedChange={(c) => onSelectAll(c === true)} />}
            </th>
            <th scope="col" className={TH}>#</th>
            <th scope="col" className={TH}>{t('reviewTable.columns.date')}</th>
            <th scope="col" className={TH}>{t('reviewTable.columns.description')}</th>
            <th scope="col" className={cn(TH, 'text-right')}>{t('reviewTable.columns.in')}</th>
            <th scope="col" className={cn(TH, 'text-right')}>{t('reviewTable.columns.out')}</th>
            <th scope="col" className={TH}>{t('reviewTable.columns.type')}</th>
            <th scope="col" className={TH}>{t('reviewTable.columns.account')}</th>
            <th scope="col" className={TH}>{t('reviewTable.columns.confidence')}</th>
            <th scope="col" className={cn(TH, 'text-center')}>{t('reviewTable.columns.skip')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <ReviewRow
              key={row.id}
              row={row}
              editable={editable}
              options={options}
              optionsReady={optionsReady}
              selected={selected.has(row.id)}
              expanded={expanded.has(row.id)}
              onSelect={onSelect}
              onToggle={toggle}
              onEdit={onEdit}
              unreadable={unreadable[row.id]}
              onUnreadable={onUnreadable}
              onInvalidDate={onInvalidDate}
              ledgerAck={ledgerAck}
              inDraft={advances.inDraft.get(row.id) ?? 0}
              onAssign={advances.onAssign}
              files={attachments.counts.get(row.id) ?? 0}
              onOpenFiles={attachments.onOpen}
            />
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={10} className="px-3 py-8 text-center text-sm text-muted-foreground">{t('reviewTable.noRows')}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
