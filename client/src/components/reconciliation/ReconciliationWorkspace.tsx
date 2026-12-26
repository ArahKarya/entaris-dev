/**
 * Matching workspace for one bank reconciliation session, as of its statement date (E2-R21).
 * Clicking a ledger entry pairs it with the first unmatched statement line of exactly the same
 * amount; Complete is offered only at a 0.00 difference.
 */
import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import i18n from '@/i18n';
import { AlertTriangle, ArrowLeft, Check, Link2, Plus, Trash2 } from 'lucide-react';
import api from '@/lib/api';
import { useRowKeys } from '@/hooks/useRowKeys';
import { formatDate, formatRupiah, toNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FormNumberInput } from '@/components/ui/number-input';
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ConfirmDialog, DateInput, EmptyState, LineCheckAlert, LoadingState, PageHeader, StatusBadge, withValidDates } from '@/components/shared';
import { useLineCheck } from '@/hooks/useLineCheck';
import { ReconciliationSummary } from './ReconciliationSummary';
import { StatementLineRow, type StatementLinePatch } from './StatementLineRow';
import {
  isStaleFigureRefusal,
  isZeroAmount,
  pickStatementLine,
  reconciliationErrorMessage,
  type Money,
} from './reconciliationMath';
import {
  reconciliationQueryKey,
  useMatchSuggestions,
  useReconciliationDetail,
  type LedgerEntry,
  type ReconciliationItem,
} from './useReconciliationDetail';

/** Human label for a book entry: description, then journal number, then the reference type. */
function ledgerEntryLabel(entry: LedgerEntry): string {
  if (entry.description) return entry.description;
  if (entry.referenceNumber) return entry.referenceNumber;
  return entry.referenceType === 'JournalEntry' ? i18n.t('finance:reconciliationWorkspace.generalJournal') : entry.referenceType;
}

interface NewItemRow {
  amount: string;
  desc: string;
  date: string;
}

const EMPTY_ROW: NewItemRow = { amount: '', desc: '', date: '' };
const num = (v: Money | null | undefined) => toNumber(v) ?? 0;
const money = (v: Money | null | undefined) => formatRupiah(v, { symbol: false });

/** Amount header with the currency unit in normal case. */
const AmountHead = ({ label }: { label: string }) => (
  <TableHead numeric className="bg-muted">
    {label} <span className="normal-case">(Rp)</span>
  </TableHead>
);

interface Props {
  id: string;
  canEdit: boolean;
  onBack: () => void;
}

export function ReconciliationWorkspace({ id, canEdit, onBack }: Props) {
  const { t } = useTranslation('finance');
  const queryClient = useQueryClient();
  const formId = useId();
  const [confirmComplete, setConfirmComplete] = useState(false);
  const [addingItems, setAddingItems] = useState(false);
  const [newItems, setNewItems] = useState<NewItemRow[]>([EMPTY_ROW]);
  const newItemKeys = useRowKeys(newItems.length);

  const [deletingItem, setDeletingItem] = useState<ReconciliationItem | null>(null);

  const detailQuery = useReconciliationDetail(id);
  const suggestions = useMatchSuggestions(id, canEdit && detailQuery.detail?.status === 'Draft');

  const invalidateDetail = () => queryClient.invalidateQueries({ queryKey: reconciliationQueryKey(id) });
  /** Shows a refusal; one that says the figures moved (a match elsewhere, a backdated posting) reloads them. */
  const refusal = (fallback: string) => (e: unknown) => {
    if (isStaleFigureRefusal(e)) void invalidateDetail();
    toast.error(reconciliationErrorMessage(e, fallback));
  };

  const matchMutation = useMutation({
    mutationFn: async ({ itemId, ledgerEntryId }: { itemId: string; ledgerEntryId: string }) =>
      api.patch(`/reconciliation/${id}/match`, { itemId, ledgerEntryId }),
    onSuccess: () => {
      invalidateDetail();
      toast.success(t('reconciliationWorkspace.toast.matched'));
    },
    onError: refusal(t('reconciliationWorkspace.toast.matchFailed')),
  });

  const unmatchMutation = useMutation({
    mutationFn: async (itemId: string) => api.patch(`/reconciliation/${id}/unmatch`, { itemId }),
    onSuccess: () => {
      invalidateDetail();
      toast.success(t('reconciliationWorkspace.toast.unmatched'));
    },
    onError: refusal(t('reconciliationWorkspace.toast.unmatchFailed')),
  });

  const completeMutation = useMutation({
    mutationFn: async () => api.post(`/reconciliation/${id}/complete`),
    onSuccess: () => {
      invalidateDetail();
      queryClient.invalidateQueries({ queryKey: ['reconciliations'] });
      toast.success(t('reconciliationWorkspace.toast.completed'));
    },
    onError: refusal(t('reconciliationWorkspace.toast.completeFailed')),
  });

  const addItemsMutation = useMutation({
    mutationFn: async (
      items: Array<{ statementAmount: number; statementDesc: string | null; statementDate: string | null }>,
    ) => api.post(`/reconciliation/${id}/items`, { items }),
    onSuccess: () => {
      invalidateDetail();
      setAddingItems(false);
      setNewItems([EMPTY_ROW]);
      toast.success(t('reconciliationWorkspace.toast.itemsAdded'));
    },
    onError: refusal(t('reconciliationWorkspace.toast.itemsFailed')),
  });

  const updateItemMutation = useMutation({
    mutationFn: async ({ itemId, patch }: { itemId: string; patch: StatementLinePatch }) =>
      api.patch(`/reconciliation/${id}/items/${itemId}`, patch),
    onSuccess: () => {
      invalidateDetail();
      toast.success(t('reconciliationWorkspace.toast.itemUpdated'));
    },
    onError: refusal(t('reconciliationWorkspace.toast.itemUpdateFailed')),
  });

  const deleteItemMutation = useMutation({
    mutationFn: async (itemId: string) => api.delete(`/reconciliation/${id}/items/${itemId}`),
    onSuccess: () => {
      invalidateDetail();
      toast.success(t('reconciliationWorkspace.toast.itemDeleted'));
    },
    onError: refusal(t('reconciliationWorkspace.toast.itemDeleteFailed')),
  });

  const updateRow = (idx: number, patch: Partial<NewItemRow>) =>
    setNewItems((rows) => rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  const lineCheck = useLineCheck(newItems, {
    isBlank: (i) => i.amount === '' && !i.desc.trim() && !i.date,
    missing: (i) => [i.amount === '' && 'amount'],
    labels: { amount: t('reconciliationWorkspace.columns.amount') },
  });

  const removeRow = (idx: number) => {
    newItemKeys.splice(idx, 1);
    setNewItems((rows) => rows.filter((_, i) => i !== idx));
  };

  const handleAddItems = () => {
    if (lineCheck.refuses()) return;
    const valid = lineCheck.filled;
    if (valid.length === 0) {
      toast.error(t('reconciliationWorkspace.toast.itemRequired'));
      return;
    }
    addItemsMutation.mutate(
      valid.map((i) => ({
        statementAmount: parseFloat(i.amount),
        statementDesc: i.desc || null,
        statementDate: i.date || null,
      })),
    );
  };

  const backButton = (
    <Button variant="outline" onClick={onBack}>
      <ArrowLeft aria-hidden />
      {t('reconciliationWorkspace.back')}
    </Button>
  );
  const crumbs = [{ label: t('reconciliationWorkspace.breadcrumb'), href: '/reconciliation' }, { label: t('reconciliationWorkspace.matching') }];

  if (detailQuery.isLoading) {
    return (
      <div className="space-y-5 pb-8">
        <PageHeader title={t('reconciliationWorkspace.title')} breadcrumbs={crumbs} actions={backButton} />
        <LoadingState label={t('reconciliationWorkspace.loading')} />
      </div>
    );
  }

  const detail = detailQuery.detail;
  if (!detail) {
    return (
      <div className="space-y-5 pb-8">
        <PageHeader title={t('reconciliationWorkspace.title')} breadcrumbs={crumbs} actions={backButton} />
        <EmptyState
          kind={detailQuery.isError ? 'error' : 'empty'}
          title={detailQuery.isError ? undefined : t('reconciliationWorkspace.notFound.title')}
          description={detailQuery.isError ? undefined : t('reconciliationWorkspace.notFound.description')}
          action={
            detailQuery.isError ? (
              <Button variant="outline" size="sm" onClick={() => detailQuery.refetch()}>
                {t('reconciliationWorkspace.retry')}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const items = detail.items ?? [];
  const ledger = detailQuery.entries;
  const isDraft = detail.status === 'Draft';
  const editable = isDraft && canEdit;
  // Complete only at a 0.00 difference as of the statement date, with at least one statement line.
  const completeBlock = items.length === 0 ? 'noItems' : !isZeroAmount(detail.difference) ? 'unbalanced' : null;
  // A Completed reconciliation has no live tally: the loaded rows are the total only once every page is in.
  const outstandingCount = detail.outstandingBook?.count ?? (detailQuery.hasMore ? null : ledger.length);

  const matchEntry = (entry: LedgerEntry) => {
    const pick = pickStatementLine(items, entry);
    if ('line' in pick) {
      matchMutation.mutate({ itemId: pick.line.id, ledgerEntryId: entry.id });
    } else if (pick.reason === 'noUnmatched') {
      toast.error(t('reconciliationWorkspace.toast.noUnmatched'));
    } else {
      toast.error(t('reconciliationWorkspace.toast.noSameAmount', { amount: formatRupiah(num(entry.debit) - num(entry.credit), { decimals: 2 }) }));
    }
  };

  return (
    <div className="space-y-5 pb-8">
      <PageHeader
        breadcrumbs={[{ label: t('reconciliationWorkspace.breadcrumb'), href: '/reconciliation' }, { label: detail.account.name }]}
        title={`${detail.account.accountNumber} - ${detail.account.name}`}
        description={t('reconciliationWorkspace.statementAsOf', { date: formatDate(detail.statementDay ?? detail.statementDate) })}
        actions={
          <>
            <StatusBadge status={detail.status} />
            {backButton}
            {editable && (
              <Button
                onClick={() => setConfirmComplete(true)}
                loading={completeMutation.isPending}
                disabled={completeBlock !== null}
                aria-describedby={completeBlock ? `${formId}-complete-block` : undefined}
              >
                <Check aria-hidden />
                {t('reconciliationWorkspace.complete')}
              </Button>
            )}
          </>
        }
      />

      {editable && completeBlock && (
        <p id={`${formId}-complete-block`} className="flex items-center gap-2 text-sm text-warning-text">
          <AlertTriangle className="size-4 shrink-0" aria-hidden />
          {t(`reconciliationWorkspace.completeBlocked.${completeBlock}`)}
        </p>
      )}

      <ReconciliationSummary detail={detail} />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Left: book transactions not matched yet */}
        <section aria-labelledby={`${formId}-book`} className="overflow-hidden rounded-lg border border-border bg-card shadow-[var(--shadow-1)]">
          <header className="border-b border-border px-4 py-3">
            <h2 id={`${formId}-book`} className="text-sm font-semibold text-foreground">
              {t('reconciliationWorkspace.book.title')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {outstandingCount === null ? (
                t('reconciliationWorkspace.book.shownMore', { count: ledger.length })
              ) : (
                <>
                  {t('reconciliationWorkspace.book.unmatched', { count: outstandingCount })}
                  {detailQuery.hasMore && ` · ${t('reconciliationWorkspace.book.shown', { count: ledger.length })}`}
                </>
              )}
            </p>
          </header>
          {ledger.length === 0 ? (
            <EmptyState compact title={t('reconciliationWorkspace.book.empty.title')} description={t('reconciliationWorkspace.book.empty.description')} />
          ) : (
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            <div role="region" aria-label={t('reconciliationWorkspace.book.region')} tabIndex={0} className="max-h-96 overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
              <table className="w-full border-collapse text-sm">
                <TableHeader className="sticky top-0 z-[1]">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="hidden bg-muted sm:table-cell">{t('reconciliationWorkspace.columns.date')}</TableHead>
                    <TableHead className="bg-muted">{t('reconciliationWorkspace.columns.description')}</TableHead>
                    <AmountHead label={t('reconciliationWorkspace.columns.amount')} />
                    {editable && (
                      <TableHead className="w-px bg-muted">
                        <span className="sr-only">{t('reconciliationWorkspace.columns.actions')}</span>
                      </TableHead>
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {ledger.map((entry) => {
                    const amount = num(entry.debit) - num(entry.credit);
                    return (
                      <TableRow key={entry.id}>
                        <TableCell className="num hidden whitespace-nowrap py-2 text-muted-foreground sm:table-cell">
                          {formatDate(entry.date)}
                        </TableCell>
                        <TableCell className="max-w-40 py-2 sm:max-w-56" title={ledgerEntryLabel(entry)}>
                          <p className="truncate text-foreground">{ledgerEntryLabel(entry)}</p>
                          {/* Mobile: date stacked here because its column is hidden. */}
                          <p className="num text-xs text-muted-foreground sm:hidden">{formatDate(entry.date)}</p>
                        </TableCell>
                        <TableCell numeric className={cn('py-2 font-medium', amount >= 0 ? 'text-foreground' : 'text-danger-text')}>
                          {money(amount)}
                        </TableCell>
                        {editable && (
                          <TableCell className="w-px whitespace-nowrap py-1 pl-1 pr-2 text-right">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => matchEntry(entry)}
                              disabled={matchMutation.isPending}
                              aria-label={t('reconciliationWorkspace.matchLabel', { entry: ledgerEntryLabel(entry), date: formatDate(entry.date) })}
                              className="text-primary-hover"
                            >
                              <Link2 aria-hidden />
                              <span className="hidden sm:inline">{t('reconciliationWorkspace.match')}</span>
                            </Button>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </table>
              {detailQuery.hasMore && (
                <div className="border-t border-border px-4 py-2 text-center">
                  <Button variant="outline" size="sm" onClick={detailQuery.loadMore} loading={detailQuery.isLoadingMore}>
                    {t('reconciliationWorkspace.book.loadMore')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Right: bank statement lines */}
        <section aria-labelledby={`${formId}-bank`} className="overflow-hidden rounded-lg border border-border bg-card shadow-[var(--shadow-1)]">
          <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
            <div>
              <h2 id={`${formId}-bank`} className="text-sm font-semibold text-foreground">
                {t('reconciliationWorkspace.bank.title')}
              </h2>
              <p className="text-xs text-muted-foreground">{t('reconciliationWorkspace.bank.count', { count: items.length })}</p>
              {suggestions.failed && <p className="text-xs text-warning-text">{t('reconciliationWorkspace.suggestion.failed')}</p>}
            </div>
            {editable && !addingItems && (
              <Button variant="outline" size="sm" onClick={() => setAddingItems(true)}>
                <Plus aria-hidden />
                {t('reconciliationWorkspace.bank.add')}
              </Button>
            )}
          </header>

          {addingItems && (
            <div className="space-y-2 border-b border-border bg-muted px-4 py-3">
              {newItems.map((item, idx) => (
                <fieldset key={newItemKeys.keyOf(idx)} className="flex flex-wrap items-center gap-2">
                  <legend className="sr-only">{t('reconciliationWorkspace.bank.item', { n: idx + 1 })}</legend>
                  <label htmlFor={`${formId}-date-${idx}`} className="sr-only">
                    {t('reconciliationWorkspace.columns.date')}
                  </label>
                  <DateInput id={`${formId}-date-${idx}`} value={item.date} onChange={(v) => updateRow(idx, { date: v })} className="w-36 shrink-0" />
                  <label htmlFor={`${formId}-desc-${idx}`} className="sr-only">
                    {t('reconciliationWorkspace.columns.description')}
                  </label>
                  <Input id={`${formId}-desc-${idx}`} value={item.desc} onChange={(e) => updateRow(idx, { desc: e.target.value })} placeholder={t('reconciliationWorkspace.columns.description')} className="min-w-0 flex-1" />
                  <label htmlFor={`${formId}-amount-${idx}`} className="sr-only">
                    {t('reconciliationWorkspace.bank.amountRp')}
                  </label>
                  <FormNumberInput
                    step="0.01"
                    id={`${formId}-amount-${idx}`}
                    value={item.amount}
                    onChange={(e) => updateRow(idx, { amount: e.target.value })}
                    placeholder={t('reconciliationWorkspace.columns.amount')}
                    className="num w-32 text-right"
                  />
                  {newItems.length > 1 && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => removeRow(idx)}
                      aria-label={t('reconciliationWorkspace.bank.removeRow', { n: idx + 1 })}
                      className="text-danger-text hover:bg-danger-subtle"
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  )}
                </fieldset>
              ))}
              <LineCheckAlert messages={lineCheck.messages} />
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="link" size="sm" onClick={() => setNewItems((rows) => [...rows, EMPTY_ROW])}>
                  <Plus aria-hidden />
                  {t('reconciliationWorkspace.bank.newRow')}
                </Button>
                <div className="flex-1" />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setAddingItems(false);
                    setNewItems([EMPTY_ROW]);
                  }}
                >
                  {t('reconciliationWorkspace.cancel')}
                </Button>
                <Button size="sm" onClick={withValidDates(handleAddItems)} loading={addItemsMutation.isPending}>
                  {t('reconciliationWorkspace.save')}
                </Button>
              </div>
            </div>
          )}

          {items.length === 0 ? (
            <EmptyState compact title={t('reconciliationWorkspace.bank.empty.title')} description={editable ? t('reconciliationWorkspace.bank.empty.description') : undefined} />
          ) : (
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            <div role="region" aria-label={t('reconciliationWorkspace.bank.region')} tabIndex={0} className="max-h-96 overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
              <table className="w-full border-collapse text-sm">
                <TableHeader className="sticky top-0 z-[1]">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-10 bg-muted">
                      <span className="sr-only">{t('reconciliationWorkspace.columns.status')}</span>
                    </TableHead>
                    <TableHead className="bg-muted">{t('reconciliationWorkspace.columns.description')}</TableHead>
                    <AmountHead label={t('reconciliationWorkspace.columns.amount')} />
                    {editable && (
                      <TableHead className="w-px bg-muted">
                        <span className="sr-only">{t('reconciliationWorkspace.columns.actions')}</span>
                      </TableHead>
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <StatementLineRow
                      key={item.id}
                      item={item}
                      editable={editable}
                      suggestion={suggestions.byItem.get(item.id)}
                      busy={matchMutation.isPending || unmatchMutation.isPending || updateItemMutation.isPending}
                      onUnmatch={() => unmatchMutation.mutate(item.id)}
                      onUseSuggestion={(ledgerEntryId) => matchMutation.mutate({ itemId: item.id, ledgerEntryId })}
                      onSave={(patch) => updateItemMutation.mutateAsync({ itemId: item.id, patch })}
                      onDelete={() => setDeletingItem(item)}
                    />
                  ))}
                </TableBody>
              </table>
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={confirmComplete}
        onOpenChange={setConfirmComplete}
        title={t('reconciliationWorkspace.completeDialog.title')}
        description={t('reconciliationWorkspace.completeDialog.description')}
        confirmLabel={t('reconciliationWorkspace.completeDialog.confirm')}
        tone="danger"
        onConfirm={() => {
          completeMutation.mutate();
          setConfirmComplete(false);
        }}
      />
      <ConfirmDialog
        open={deletingItem !== null}
        onOpenChange={(open) => !open && setDeletingItem(null)}
        title={t('reconciliationWorkspace.deleteItemDialog.title')}
        description={t('reconciliationWorkspace.deleteItemDialog.description', {
          item: deletingItem?.statementDesc || t('reconciliationWorkspace.noDescription'),
          amount: formatRupiah(deletingItem?.statementAmount, { decimals: 2 }),
        })}
        confirmLabel={t('reconciliationWorkspace.deleteItemDialog.confirm')}
        tone="danger"
        onConfirm={() => {
          if (deletingItem) deleteItemMutation.mutate(deletingItem.id);
          setDeletingItem(null);
        }}
      />
    </div>
  );
}
