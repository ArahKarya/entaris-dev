/**
 * A queued purchase invoice price revision (PurchaseInvoiceRevisePrice): the total the requester's
 * preview stored (previewTotalDelta) beside a fresh server preview of the same lines. Approve
 * posts only when both agree within Rp 0,01 (owner decision #14), so a change is flagged here first.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { RevisionPreviewPanel } from '@/components/invoice-detail/RevisionPreviewPanel';
import { useRevisionPreview } from '@/components/invoice-detail/useRevisionPreview';
import { previewChanged, queuedRevisionLines } from '@/components/invoice-detail/revise-price';

interface QueuedRevisionPreviewProps {
  invoiceId: string | null;
  payload: { lines?: unknown; previewTotalDelta?: unknown } | null | undefined;
}

export function QueuedRevisionPreview({ invoiceId, payload }: QueuedRevisionPreviewProps) {
  const { t } = useTranslation('approvals');
  const lines = useMemo(() => queuedRevisionLines(payload?.lines), [payload?.lines]);
  const state = useRevisionPreview(invoiceId, lines);
  const stored = payload?.previewTotalDelta == null ? null : Number(payload.previewTotalDelta);
  const latest = state.preview?.totalDelta;
  const changed = latest !== undefined && !state.loading && previewChanged(stored, latest);
  return (
    <section aria-label={t('revisePreview.title')} className="space-y-2">
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="rounded-lg border border-border px-3 py-2">
          <p className="text-muted-foreground">{t('revisePreview.stored')}</p>
          <p className="num font-semibold">{stored === null ? t('revisePreview.none') : formatRupiah(stored)}</p>
        </div>
        <div className={cn('rounded-lg border border-border px-3 py-2', changed && 'border-warning/40 bg-warning-subtle')}>
          <p className="text-muted-foreground">{t('revisePreview.latest')}</p>
          <p className="num font-semibold">{latest === undefined ? '—' : formatRupiah(Number(latest))}</p>
        </div>
      </div>
      {changed && (
        <p role="alert" className="rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">
          {stored === null ? t('revisePreview.missing') : t('revisePreview.changed')}
        </p>
      )}
      <RevisionPreviewPanel state={state} />
    </section>
  );
}
