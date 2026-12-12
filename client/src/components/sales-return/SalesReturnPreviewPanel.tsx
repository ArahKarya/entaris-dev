/**
 * Server figures of a sales return (POST /sales-returns/preview, E4-R5): the invoice's discount,
 * other charges and PPh in the quantity share of the returned lines, and the split between
 * the receivable and the Customer credit. The client computes none of them.
 */
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { SalesReturnPreviewState } from './useSalesReturnPreview';

interface SalesReturnPreviewPanelProps {
  state: SalesReturnPreviewState;
  className?: string;
}

type PreviewRow = 'grossAmount' | 'adjustment' | 'subtotal' | 'taxAmount' | 'pphAmount' | 'totalReturn' | 'arReduce' | 'credit';

interface RowSpec {
  key: PreviewRow;
  value: string;
  strong?: boolean;
  /** Shown with its sign (a discount share is negative). */
  signed?: boolean;
  /** Shown as a deduction from the total. */
  minus?: boolean;
  /** Hidden when zero. */
  optional?: boolean;
  sub?: boolean;
}

function amountText(spec: RowSpec): string {
  const n = Number(spec.value);
  if (spec.minus) return n === 0 ? formatRupiah(0) : `−${formatRupiah(n)}`;
  if (spec.signed && n > 0) return `+${formatRupiah(n)}`;
  return formatRupiah(n);
}

export function SalesReturnPreviewPanel({ state, className }: SalesReturnPreviewPanelProps) {
  const { t } = useTranslation('sales');
  const { preview, error, loading } = state;
  const shell = cn('rounded-lg border border-border bg-muted/40 p-3 text-sm', className);

  if (error && !loading) {
    return (
      <div role="alert" className={cn(shell, 'flex gap-2 border-warning/30 bg-warning-subtle text-warning-text')}>
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div>
          <p className="font-medium">{t('salesReturnModal.preview.refused')}</p>
          <p>{error}</p>
        </div>
      </div>
    );
  }
  if (!preview && !loading) return null;

  const valueless = preview !== undefined && Number(preview.totalReturn) === 0;
  const rows: RowSpec[] = preview
    ? [
        { key: 'grossAmount', value: preview.grossAmount },
        { key: 'adjustment', value: preview.adjustment, signed: true, optional: true },
        { key: 'subtotal', value: preview.subtotal },
        { key: 'taxAmount', value: preview.taxAmount, optional: true },
        { key: 'pphAmount', value: preview.pphAmount, minus: true, optional: true },
        { key: 'totalReturn', value: preview.totalReturn, strong: true },
        { key: 'arReduce', value: preview.arReduce, sub: true },
        { key: 'credit', value: preview.credit, sub: true, optional: true },
      ]
    : [];

  return (
    <section aria-label={t('salesReturnModal.preview.title')} aria-busy={loading} className={shell}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">{t('salesReturnModal.preview.title')}</h3>
        {loading && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" aria-hidden /> {t('salesReturnModal.preview.loading')}
          </span>
        )}
      </div>
      {preview && valueless && <p className={cn('text-muted-foreground', loading && 'opacity-60')}>{t('salesReturnModal.summary.qtyOnly')}</p>}
      {preview && !valueless && (
        <dl className={cn('grid grid-cols-[1fr_auto] gap-x-3 gap-y-1', loading && 'opacity-60')}>
          {rows
            .filter((r) => !r.optional || Number(r.value) !== 0)
            .map((r) => (
              <div key={r.key} className={cn('contents', r.strong && '[&>*]:border-t [&>*]:border-border [&>*]:pt-1')}>
                <dt className={cn('text-muted-foreground', r.strong && 'font-semibold text-foreground')}>
                  {r.sub ? '↳ ' : ''}{t(`salesReturnModal.preview.rows.${r.key}` as const)}
                </dt>
                <dd className={cn('num text-right tabular-nums', r.strong && 'font-semibold text-foreground')}>{amountText(r)}</dd>
              </div>
            ))}
        </dl>
      )}
      <p className="mt-2 text-xs text-muted-foreground">{t('salesReturnModal.preview.note')}</p>
    </section>
  );
}
