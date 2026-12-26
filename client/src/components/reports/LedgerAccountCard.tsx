import { memo, useId } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { focusRing } from '@/components/ui/styles';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { JournalNumberButton } from './JournalNumberButton';
import { ledgerBalanceText } from './ledgerBalance';
import { useLedgerLinePages } from './ledgerPaging';

export interface LedgerEntry {
  id: string;
  date: string;
  debit: number;
  credit: number;
  description: string;
  referenceType: string | null;
  referenceId?: string;
  /** Number of the journal behind the line; null when the line has none, absent from an older server. */
  entryNumber?: string | null;
  runningBalance: number;
}

export interface AccountLedger {
  accountId: string;
  accountNumber: string;
  accountName: string;
  rootType: string;
  /** Balance before startDate (0 for all history). */
  openingBalance: number;
  /** Running balance before this page's first line. */
  pageOpeningBalance?: number;
  entries: LedgerEntry[];
  /** Totals and closing cover the whole period, also when `entries` is only the first page. */
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  isGroup?: boolean;
  isActive?: boolean;
  /** More lines follow in GET /reports/ledger-detail with `cursor` = nextCursor. */
  truncated?: boolean;
  nextCursor?: string | null;
}

/** GET /reports/ledger-book: one page of accounts. */
export interface LedgerBookResponse {
  accounts: AccountLedger[];
  truncated: boolean;
  nextAccountCursor: string | null;
}

const TH = 'sticky top-0 z-10 border-b border-border bg-muted px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground';

interface Props {
  account: AccountLedger;
  expanded: boolean;
  onToggle: (accountId: string) => void;
  /** The book's range, for the further line pages ('' = open end). */
  startDate: string;
  endDate: string;
  /** When the book response holding this account was fetched (dataUpdatedAt); keys the further pages. */
  snapshot: number;
  /** Opens the journal of a line; the page holds the one drawer. */
  onOpenJournal: (journalId: string) => void;
}

/**
 * One collapsible account block of the general ledger: the opening balance as the first row, the
 * book's first page of lines, then "load more" pages from ledger-detail while the account is
 * truncated. Totals and closing come from the server over the whole range.
 */
function LedgerAccountCardBase({ account, expanded, onToggle, startDate, endDate, snapshot, onOpenJournal }: Props) {
  const balanceText = (value: number) => ledgerBalanceText(value, account.rootType, { symbol: false });
  const { t } = useTranslation('reports');
  const panelId = useId();
  const closingNegative = account.closingBalance < 0;
  const more = useLedgerLinePages(account.accountId, { startDate, endDate }, {
    firstCursor: account.truncated ? (account.nextCursor ?? null) : null,
    auto: false,
    snapshot,
  });
  // Only a truncated account reads further pages (a null cursor would be the drawer's from-the-start key).
  const entries = account.truncated && more.entries.length > 0 ? [...account.entries, ...more.entries] : account.entries;
  const hasMore = !!account.truncated && more.hasMore;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card shadow-[var(--shadow-1)]" aria-label={`${account.accountNumber} ${account.accountName}`}>
      <h2 className="text-base">
        <button
          type="button"
          onClick={() => onToggle(account.accountId)}
          aria-expanded={expanded}
          aria-controls={panelId}
          className={cn('flex min-h-11 w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-muted/50', focusRing)}
        >
          <span className="flex min-w-0 items-center gap-3">
            {expanded ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
            <span className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{account.accountNumber}</span>
            <span className="text-sm font-semibold">{account.accountName}</span>
            {account.isGroup && <Badge variant="neutral">{t('ledgerAccountCard.groupBadge')}</Badge>}
            {account.isActive === false && <Badge variant="warning">{t('ledgerAccountCard.inactiveBadge')}</Badge>}
            <span className="text-xs uppercase text-muted-foreground">
              {t(hasMore ? 'ledgerAccountCard.entryCountMore' : 'ledgerAccountCard.entryCount', { count: entries.length })}
            </span>
          </span>
          <span className="ml-7 text-left sm:ml-0 sm:text-right">
            <span className="block text-xs text-muted-foreground">{t('reportsShared.closingBalance')}</span>
            <span className={cn('num text-sm font-medium', closingNegative && 'text-danger-text')}>{balanceText(account.closingBalance)}</span>
          </span>
        </button>
      </h2>

      {expanded && (
        <div
          id={panelId}
          role="region"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          aria-label={t('ledgerAccountCard.regionLabel', { name: account.accountName })}
          className={cn('max-h-[60vh] overflow-auto border-t border-border', focusRing)}
        >
          <table className="w-full border-collapse text-sm">
            <caption className="sr-only">{t('ledgerAccountCard.caption', { number: account.accountNumber, name: account.accountName })}</caption>
            <thead>
              <tr>
                <th scope="col" className={cn(TH, 'text-left')}>{t('reportsShared.date')}</th>
                <th scope="col" className={cn(TH, 'text-left')}>{t('ledgerAccountCard.journalNumber')}</th>
                <th scope="col" className={cn(TH, 'text-left')}>{t('reportsShared.description')}</th>
                <th scope="col" className={cn(TH, 'text-right')}>{t('reportsShared.debit')}</th>
                <th scope="col" className={cn(TH, 'text-right')}>{t('reportsShared.credit')}</th>
                <th scope="col" className={cn(TH, 'text-right')}>{t('reportsShared.balance')}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-border bg-info-subtle">
                <th scope="row" colSpan={5} className="px-4 py-2 text-left text-xs font-medium italic text-info-text">{t('reportsShared.openingBalance')}</th>
                <td className="num px-4 py-2 text-right text-xs font-medium text-info-text">{balanceText(account.openingBalance)}</td>
              </tr>
              {entries.map((entry) => (
                <tr key={entry.id} className="border-b border-border hover:bg-muted/50">
                  <td className="whitespace-nowrap px-4 py-2 text-xs text-muted-foreground">{formatDate(entry.date)}</td>
                  <td className="px-4 py-2 text-xs"><JournalNumberButton entry={entry} onOpen={onOpenJournal} /></td>
                  <td className="min-w-48 px-4 py-2 text-xs">{entry.description || '—'}</td>
                  <td className="num px-4 py-2 text-right text-xs">
                    {entry.debit > 0 ? formatRupiah(entry.debit, { symbol: false }) : <span className="text-muted-foreground">—</span>}
                  </td>
                  <td className="num px-4 py-2 text-right text-xs">
                    {entry.credit > 0 ? formatRupiah(entry.credit, { symbol: false }) : <span className="text-muted-foreground">—</span>}
                  </td>
                  <td className={cn('num whitespace-nowrap px-4 py-2 text-right text-xs font-medium', entry.runningBalance < 0 && 'text-danger-text')}>
                    {balanceText(entry.runningBalance)}
                  </td>
                </tr>
              ))}
              {entries.length === 0 && (
                <tr className="border-b border-border">
                  <td colSpan={6} className="px-4 py-4 text-center text-xs text-muted-foreground">{t('ledgerAccountCard.noEntries')}</td>
                </tr>
              )}
              {/* The sentence also prints: totals and closing below cover lines the printout does not hold. */}
              {hasMore && (
                <tr className="border-b border-border bg-warning-subtle">
                  <td colSpan={6} className="px-4 py-2 text-xs text-warning-text">
                    <span role="status" className="mr-3 inline-block py-1">
                      {more.isError ? t('ledgerAccountCard.moreFailed') : t('ledgerAccountCard.truncated', { count: entries.length })}
                    </span>
                    <Button variant="outline" size="sm" className="no-print max-sm:h-11" onClick={more.loadMore} loading={more.isFetching}>
                      {more.isError ? t('kit.state.retry') : t('ledgerAccountCard.loadMore')}
                    </Button>
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-border-strong bg-muted font-semibold">
                <th scope="row" colSpan={3} className="px-4 py-2.5 text-left text-xs">{t('ledgerAccountCard.totalEntries')}</th>
                <td className="num px-4 py-2.5 text-right text-xs">{formatRupiah(account.totalDebit, { symbol: false })}</td>
                <td className="num px-4 py-2.5 text-right text-xs">{formatRupiah(account.totalCredit, { symbol: false })}</td>
                <td className={cn('num whitespace-nowrap px-4 py-2.5 text-right text-xs font-bold', closingNegative && 'text-danger-text')}>
                  {balanceText(account.closingBalance)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

export const LedgerAccountCard = memo(LedgerAccountCardBase);
