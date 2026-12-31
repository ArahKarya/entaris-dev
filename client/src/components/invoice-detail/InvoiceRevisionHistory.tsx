/** Price revision history of a purchase invoice (E5-R13, `revisions` of GET /purchase/invoices/:id). */
import { useTranslation } from 'react-i18next';
import { formatRupiah, LOCALE } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface InvoiceRevisionEntry {
  id: string;
  seq: number;
  reason: string;
  totalDelta: string | number;
  /** Part of it that changed PPN Masukan. */
  vatCreditedDelta?: string | number | null;
  status: 'Active' | 'Cancelled';
  isLegacy: boolean;
  createdAt: string;
  journalEntry?: { entryNumber: string } | null;
  user?: { fullName: string } | null;
  /** Snapshot per line; empty for a revision recorded from an old journal (backfill). */
  lines?: { itemId: string; itemName?: string; revised?: boolean; old?: { rate?: string }; new?: { rate?: string } }[] | null;
}

interface InvoiceRevisionHistoryProps {
  revisions: readonly InvoiceRevisionEntry[];
}

const fmtDate = (v: string) => new Date(v).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short', year: 'numeric' });
const fmtRate = (v: string | undefined) => (v === undefined ? '—' : Number(v).toLocaleString(LOCALE, { maximumFractionDigits: 6 }));

export function InvoiceRevisionHistory({ revisions }: InvoiceRevisionHistoryProps) {
  const { t } = useTranslation('sales');
  const { t: tv } = useTranslation('vat');
  if (revisions.length === 0) return null;
  return (
    <section aria-labelledby="invoice-revision-history">
      <h3 id="invoice-revision-history" className="mb-2 text-sm font-semibold text-foreground">{t('invoiceRevisionHistory.title')}</h3>
      <ol className="space-y-2">
        {revisions.map((r) => {
          const delta = Number(r.totalDelta);
          const cancelled = r.status === 'Cancelled';
          const revised = (r.lines ?? []).filter((l) => l.revised !== false);
          return (
            <li key={r.id} className={cn('rounded-lg border border-border p-3 text-xs', cancelled && 'opacity-70')}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {t('invoiceRevisionHistory.revision', { seq: r.seq })}
                  {r.journalEntry && <span className="ml-2 font-mono text-muted-foreground">{r.journalEntry.entryNumber}</span>}
                </span>
                <span className={cn('num font-semibold tabular-nums', cancelled && 'line-through')}>
                  {delta > 0 ? '+' : ''}{formatRupiah(delta)}
                </span>
              </div>
              <p className="mt-0.5 text-muted-foreground">
                {fmtDate(r.createdAt)}{r.user?.fullName ? ` · ${r.user.fullName}` : ''}
                {cancelled && <span className="ml-2 rounded-sm border border-border px-1.5">{t('invoiceRevisionHistory.cancelled')}</span>}
                {r.isLegacy && <span className="ml-2 rounded-sm border border-border px-1.5">{t('invoiceRevisionHistory.legacy')}</span>}
              </p>
              {Number(r.vatCreditedDelta ?? 0) !== 0 && (
                <p className="num mt-0.5 text-muted-foreground">
                  {tv('purchase.revision.history', { amount: `${Number(r.vatCreditedDelta) > 0 ? '+' : ''}${formatRupiah(Number(r.vatCreditedDelta))}` })}
                </p>
              )}
              <p className="mt-1 text-foreground">{r.reason}</p>
              {revised.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-muted-foreground">
                  {revised.map((l) => (
                    <li key={l.itemId} className="flex justify-between gap-2">
                      <span className="min-w-0 truncate">{l.itemName}</span>
                      <span className="num shrink-0 tabular-nums">{fmtRate(l.old?.rate)} → {fmtRate(l.new?.rate)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
