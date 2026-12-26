import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatRupiah, formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { EmptyState, LoadingState } from '@/components/shared';
import { Button } from '@/components/ui/button';
import JournalDetailDrawer from '@/components/JournalDetailDrawer';
import { JournalNumberButton } from './JournalNumberButton';
import { ledgerBalanceText } from './ledgerBalance';
import { useLedgerLinePages } from './ledgerPaging';

interface LedgerDetailDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  accountId: string | null;
  accountName: string;
  startDate?: string;
  endDate?: string;
}

const LedgerDetailDrawer: React.FC<LedgerDetailDrawerProps> = ({
  isOpen,
  onClose,
  accountId,
  accountName,
  startDate,
  endDate,
}) => {
  const { t } = useTranslation('reports');
  const [journalId, setJournalId] = useState<string | null>(null);

  // Pages of ledger-detail from the first line of the range (E2-R17): the opening balance first, the
  // running balance continuing across pages, "load more" while the account is truncated.
  const ledger = useLedgerLinePages(accountId, { startDate, endDate }, { firstCursor: null, auto: isOpen });
  const { first: data, entries, isLoading, isError, refetch } = ledger;

  const th = 'px-3 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground';
  // An account with an opening balance but no line in the range still shows its opening and closing.
  const hasRows = entries.length > 0 || (!!data && data.openingBalance !== 0);
  // The side is written out when the balance lies on the opposite one, not shown by colour alone.
  const balanceCell = (value: number) => (
    <span className={value < 0 ? 'text-danger-text' : 'text-foreground'}>{ledgerBalanceText(value, data?.rootType)}</span>
  );

  return (
    <>
    <Sheet open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="lg">
        <SheetHeader>
          <SheetTitle className="truncate">{accountName}</SheetTitle>
          <SheetDescription>{data?.accountNumber || ''} &middot; {t('ledgerDetailDrawer.subtitle')}</SheetDescription>
        </SheetHeader>

        <SheetBody role="region" aria-label={t('ledgerDetailDrawer.bodyLabel')} tabIndex={0}>
          {isLoading ? (
            <LoadingState label={t('ledgerDetailDrawer.loading')} />
          ) : isError && !data ? (
            <EmptyState
              kind="error"
              title={t('ledgerDetailDrawer.errorTitle')}
              description={t('ledgerDetailDrawer.errorDescription')}
              action={<Button variant="outline" onClick={() => refetch()}>{t('kit.state.retry')}</Button>}
            />
          ) : !data || !hasRows ? (
            <EmptyState title={t('ledgerDetailDrawer.emptyTitle')} description={t('ledgerDetailDrawer.emptyDescription')} />
          ) : (
            <div className="space-y-3">
              {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable at phone width */}
              <div className="overflow-x-auto rounded-lg border border-border" role="region" aria-label={t('ledgerDetailDrawer.tableLabel')} tabIndex={0}>
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="bg-muted/50">
                      <th scope="col" className={cn(th, 'text-left')}>{t('reportsShared.date')}</th>
                      <th scope="col" className={cn(th, 'text-left')}>{t('ledgerAccountCard.journalNumber')}</th>
                      <th scope="col" className={cn(th, 'text-left')}>{t('reportsShared.description')}</th>
                      <th scope="col" className={cn(th, 'text-right')}>{t('reportsShared.debit')}</th>
                      <th scope="col" className={cn(th, 'text-right')}>{t('reportsShared.credit')}</th>
                      <th scope="col" className={cn(th, 'text-right')}>{t('reportsShared.balance')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-t border-border bg-info-subtle">
                      <th scope="row" colSpan={5} className="px-3 py-2.5 text-left text-xs font-medium italic text-info-text">{t('reportsShared.openingBalance')}</th>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums">{balanceCell(data.openingBalance)}</td>
                    </tr>
                    {entries.map((entry) => (
                      <tr key={entry.id} className="border-t border-border hover:bg-accent/50">
                        <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{formatDate(entry.date)}</td>
                        <td className="px-3 py-2.5">
                          <JournalNumberButton entry={entry} onOpen={setJournalId} />
                        </td>
                        <td className="max-w-[200px] truncate px-3 py-2.5 text-muted-foreground" title={entry.description || ''}>
                          {entry.description || '—'}
                        </td>
                        <td className={cn('whitespace-nowrap px-3 py-2.5 text-right tabular-nums', entry.debit > 0 ? 'text-foreground' : 'text-muted-foreground')}>
                          {entry.debit > 0 ? formatRupiah(entry.debit) : '—'}
                        </td>
                        <td className={cn('whitespace-nowrap px-3 py-2.5 text-right tabular-nums', entry.credit > 0 ? 'text-foreground' : 'text-muted-foreground')}>
                          {entry.credit > 0 ? formatRupiah(entry.credit) : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums">{balanceCell(entry.runningBalance)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-border-strong bg-muted/50 font-semibold">
                      <th scope="row" colSpan={3} className="px-3 py-2.5 text-left text-xs">{t('ledgerAccountCard.totalEntries')}</th>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">{formatRupiah(data.totalDebit)}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">{formatRupiah(data.totalCredit)}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">{balanceCell(data.closingBalance)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              {ledger.hasMore && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning bg-warning-subtle p-3 text-xs text-warning-text">
                  <span role="status">
                    {isError ? t('ledgerAccountCard.moreFailed') : t('ledgerAccountCard.truncated', { count: entries.length })}
                  </span>
                  <Button variant="outline" size="sm" className="no-print" onClick={ledger.loadMore} loading={ledger.isFetching}>
                    {isError ? t('kit.state.retry') : t('ledgerAccountCard.loadMore')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
    <JournalDetailDrawer journalEntryId={journalId} onClose={() => setJournalId(null)} />
    </>
  );
};

export default LedgerDetailDrawer;
