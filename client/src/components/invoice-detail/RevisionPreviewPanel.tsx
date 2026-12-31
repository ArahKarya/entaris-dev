/**
 * Server preview of a purchase invoice price revision (PR-7.10c): what posting would write now,
 * computed by the real revision in a rolled-back transaction. Shared by the revise dialog and the
 * approval detail of a queued revision.
 */
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { RevisionPreviewState } from './useRevisionPreview';

interface RevisionPreviewPanelProps {
  state: RevisionPreviewState;
  /** Shown instead of the figures while there is nothing to preview. */
  emptyText?: string;
  className?: string;
}

type PreviewRow = 'totalDelta' | 'toInputVat' | 'toStock' | 'toVariance' | 'toLineAccounts' | 'toCredit' | 'grandTotal' | 'outstanding';

/** Rows shown only when not zero. */
const HIDDEN_AT_ZERO: readonly PreviewRow[] = ['toInputVat', 'toLineAccounts', 'toCredit'];

const signed = (v: string | number) => {
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${formatRupiah(n)}`;
};

export function RevisionPreviewPanel({ state, emptyText, className }: RevisionPreviewPanelProps) {
  const { t } = useTranslation('sales');
  const { t: tv } = useTranslation('vat');
  const { preview, error, loading } = state;
  const shell = cn('rounded-lg border border-border bg-muted/40 p-3 text-xs', className);

  if (error && !loading) {
    return (
      <div role="alert" className={cn(shell, 'flex gap-2 border-warning/30 bg-warning-subtle text-warning-text')}>
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div>
          <p className="font-medium">{t('revisionPreview.refused')}</p>
          <p>{error}</p>
        </div>
      </div>
    );
  }
  if (!preview && !loading) return emptyText ? <p className={cn(shell, 'text-muted-foreground')}>{emptyText}</p> : null;

  const rows: { key: PreviewRow; value: string | undefined; strong?: boolean; signedValue?: boolean }[] = [
    { key: 'totalDelta', value: preview?.totalDelta, strong: true, signedValue: true },
    { key: 'toInputVat', value: preview?.toInputVat ?? '0', signedValue: true },
    { key: 'toStock', value: preview?.toStock, signedValue: true },
    { key: 'toVariance', value: preview?.toVariance, signedValue: true },
    { key: 'toLineAccounts', value: preview?.toLineAccounts, signedValue: true },
    { key: 'toCredit', value: preview?.toCredit ?? '0' },
    { key: 'grandTotal', value: preview?.grandTotal },
    { key: 'outstanding', value: preview?.outstanding },
  ];
  return (
    <section aria-label={t('revisionPreview.title')} aria-busy={loading} className={shell}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">{t('revisionPreview.title')}</h3>
        {loading && (
          <span role="status" className="inline-flex items-center gap-1 text-muted-foreground">
            <Loader2 className="size-3 animate-spin" aria-hidden /> {t('revisionPreview.loading')}
          </span>
        )}
      </div>
      {preview && (
        <dl className={cn('grid grid-cols-[1fr_auto] gap-x-3 gap-y-1', loading && 'opacity-60')}>
          {rows
            .filter((r) => !HIDDEN_AT_ZERO.includes(r.key) || Number(r.value) !== 0)
            .map((r) => (
              <div key={r.key} className="contents">
                <dt className={cn('text-muted-foreground', r.strong && 'font-medium text-foreground')}>{r.key === 'toInputVat' ? tv('purchase.revision.toInputVat') : t(`revisionPreview.rows.${r.key}` as const)}</dt>
                <dd className={cn('num text-right tabular-nums', r.strong && 'font-semibold text-foreground')}>
                  {r.value === undefined ? '—' : r.signedValue ? signed(r.value) : formatRupiah(Number(r.value))}
                </dd>
              </div>
            ))}
        </dl>
      )}
      {preview && preview.lines.length > 0 && (
        <ul className="mt-2 space-y-0.5 border-t border-border pt-2">
          {preview.lines.map((l) => (
            <li key={l.itemId} className="flex justify-between gap-2">
              <span className="min-w-0 truncate">{l.itemName}</span>
              <span className="num shrink-0 tabular-nums">
                {formatRupiah(Number(l.old.amount))} → {formatRupiah(Number(l.new.amount))}
              </span>
            </li>
          ))}
        </ul>
      )}
      {preview && Number(preview.toCredit ?? 0) > 0 && (
        <p className="mt-2 text-[11px] text-foreground">{t('revisionPreview.creditNote', { amount: formatRupiah(Number(preview.toCredit)) })}</p>
      )}
      <p className="mt-2 text-[11px] text-muted-foreground">{t('revisionPreview.note')}</p>
    </section>
  );
}
