/** What a return of goods that are not billed yet would post: stock value and, for goods given away, their PPN. */
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { SalesReturnPreviewPanel } from './SalesReturnPreviewPanel';
import type { DeliveryReturnPreview, SalesReturnPreviewState } from './useSalesReturnPreview';

export function DeliveryReturnPreviewPanel({ state }: { state: SalesReturnPreviewState<DeliveryReturnPreview> }) {
  const { t } = useTranslation('deliveryReturn');
  const { preview, error, loading } = state;
  if (error && !loading) return <SalesReturnPreviewPanel state={{ ...state, preview: undefined }} />;
  if (!preview && !loading) return null;
  return (
    <section aria-label={t('preview.title')} aria-busy={loading} className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">{t('preview.title')}</h3>
        {loading && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" aria-hidden /> {t('preview.loading')}
          </span>
        )}
      </div>
      {preview && (
        <dl className={cn('grid grid-cols-[1fr_auto] gap-x-3 gap-y-1', loading && 'opacity-60')}>
          <dt className="text-muted-foreground">{t('preview.stockValue')}</dt>
          <dd className="num text-right tabular-nums">{formatRupiah(Number(preview.stockValue))}</dd>
          {Number(preview.taxAmount) !== 0 && (
            <>
              <dt className="text-muted-foreground">{t('preview.taxAmount')}</dt>
              <dd className="num text-right tabular-nums">{formatRupiah(Number(preview.taxAmount))}</dd>
            </>
          )}
        </dl>
      )}
      <p className="mt-2 text-xs text-muted-foreground">{t(preview?.freeGoods ? 'preview.noteFree' : 'preview.note')}</p>
    </section>
  );
}
