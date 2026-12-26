/** What a disposal will post, from the server's preview: figures, depreciation posted with it, journal. */
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { ScrollBody } from '@/components/ui/scroll-box';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { JournalPreview } from './JournalPreview';
import { businessDay, periodMonth, type DisposalPreview } from './disposal';
import { monthLabel } from './fixed-asset-utils';

/** Months in the order given, each with its amount; long lists scroll. */
export function MonthAmounts({ label, months }: { label: string; months: readonly { entryId: string; periodDate: string; amount: string | number; journalDate?: string }[] }) {
  const { t } = useTranslation('finance');
  return (
    <ScrollBody label={label} className="max-h-40 flex-none">
      <ul aria-label={label} className="text-sm">
        {months.map((m) => {
          const moved = m.journalDate && m.journalDate !== businessDay(m.periodDate);
          return (
            <li key={m.entryId} className="flex justify-between gap-3 py-0.5">
              <span>
                {monthLabel(periodMonth(m.periodDate))}
                {moved && <span className="block text-xs">{t('disposeAssetDialog.journalDated', { date: formatDate(m.journalDate) })}</span>}
              </span>
              <span className="num shrink-0">{formatRupiah(m.amount)}</span>
            </li>
          );
        })}
      </ul>
    </ScrollBody>
  );
}

export function DisposalPreviewPanel({ preview, outdated }: { preview: DisposalPreview; outdated: boolean }) {
  const { t } = useTranslation('finance');
  const { gainLoss } = preview;
  const result = gainLoss > 0 ? 'gain' : gainLoss < 0 ? 'loss' : 'even';
  const figures = [
    { key: 'cost', label: t('disposeAssetDialog.figures.cost'), value: preview.acquisitionCost },
    { key: 'accumulated', label: t('disposeAssetDialog.figures.accumulated'), value: preview.accumulatedDepreciation },
    { key: 'bookValue', label: t('disposeAssetDialog.figures.bookValue'), value: preview.bookValue },
    { key: 'result', label: t(`disposeAssetDialog.figures.${result}`), value: Math.abs(gainLoss) },
  ];
  return (
    <section aria-label={t('disposeAssetDialog.preview')} aria-busy={outdated} className={cn('space-y-3', outdated && 'opacity-60')}>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {figures.map((f) => (
          <div key={f.key} className="min-w-0 rounded-md border border-border px-3 py-2">
            <dt className="text-xs text-muted-foreground">{f.label}</dt>
            <dd className={cn('num mt-0.5 text-sm font-medium', f.key === 'result' && result === 'loss' ? 'text-danger-text' : 'text-foreground')}>
              {formatRupiah(f.value)}
            </dd>
          </div>
        ))}
      </dl>

      {preview.items.length > 0 && (
        <div className="rounded-md border border-border px-3 py-2.5">
          <p className="text-xs font-medium text-muted-foreground">{t('disposeAssetDialog.depreciation', { count: preview.items.length })}</p>
          <MonthAmounts label={t('disposeAssetDialog.depreciationList')} months={preview.items} />
        </div>
      )}

      <JournalPreview
        title={t('disposeAssetDialog.journal')}
        lines={preview.lines.map((l) => ({
          side: l.debit > 0 ? 'DR' : 'CR',
          account: l.accountId ? `${l.accountNumber} ${l.accountName}` : <span className="text-warning-text">{t('disposeAssetDialog.accountMissing')}</span>,
          amount: formatRupiah(l.debit > 0 ? l.debit : l.credit),
        }))}
      />

      {preview.warnings.length > 0 && (
        <ul aria-label={t('disposeAssetDialog.warnings')} className="space-y-1.5 text-sm">
          {preview.warnings.map((w) => (
            <li key={w} className="flex items-start gap-2 text-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              {w}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
