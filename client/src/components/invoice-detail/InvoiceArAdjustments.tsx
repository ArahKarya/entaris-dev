/**
 * Penyesuaian Piutang (E4-R15): "Tutup sisa" closes a sales invoice's small remainder with an ARJ
 * adjustment (DR Pembulatan / CR Piutang) when the outstanding is at most the company limit, and
 * lists the invoice's adjustments, cancelled ones faded. The server decides the amount (the
 * outstanding under lock); the client sends what it showed so a payment in between is refused.
 */
import { useState } from 'react';
import { Ban, Scissors } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDate, formatRupiah } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/shared';
import { canCloseRemainder } from './useArAdjustments';

export interface ArAdjustmentEntry {
  id: string;
  adjustmentNumber: string;
  date: string;
  amount: number | string;
  status: 'Submitted' | 'Cancelled' | 'Draft';
  reason?: string | null;
}

interface InvoiceArAdjustmentsProps {
  adjustments: ArAdjustmentEntry[];
  outstanding: number;
  /** company_settings.small_balance_limit as sent by the invoice detail. */
  limit: number;
  invoiceCancelled: boolean;
  /** Omitted when the user may not edit sales invoices. */
  onClose?: (amount: number) => Promise<unknown>;
  /** Omitted when the user may not cancel (no doc.cancel). */
  onCancel?: (adjustmentId: string) => Promise<unknown>;
  closing?: boolean;
  cancelling?: boolean;
  /** A queued close (SalesInvoiceCloseRemainder) waits for approval: the button is disabled. */
  pendingApproval?: boolean;
}

export function InvoiceArAdjustments({
  adjustments, outstanding, limit, invoiceCancelled, onClose, onCancel, closing = false, cancelling = false, pendingApproval = false,
}: InvoiceArAdjustmentsProps) {
  const { t } = useTranslation('sales');
  const [confirmClose, setConfirmClose] = useState(false);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const closable = !!onClose && canCloseRemainder(outstanding, limit, invoiceCancelled);
  if (adjustments.length === 0 && !closable) return null;

  return (
    <div className="space-y-2 border-b border-border px-6 py-3">
      {adjustments.length > 0 && (
        <>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceArAdjustments.title')}</h3>
          <ul className="space-y-2">
            {adjustments.map((a) => {
              const cancelled = a.status === 'Cancelled';
              return (
                <li
                  key={a.id}
                  className={cn('flex items-center justify-between gap-2 rounded-lg border p-3 text-sm', cancelled ? 'border-border bg-muted/40 opacity-70' : 'border-border')}
                >
                  <div className="min-w-0">
                    <p className={cn('font-medium', cancelled && 'line-through')}>{a.adjustmentNumber}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDate(a.date)}
                      {cancelled ? ` · ${t('invoiceArAdjustments.cancelled')}` : ''}
                      {a.reason ? ` · ${a.reason}` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={cn('tabular-nums', cancelled && 'line-through')}>{formatRupiah(Number(a.amount))}</span>
                    {!cancelled && onCancel && (
                      <Button variant="ghost" size="sm" onClick={() => setCancelId(a.id)} aria-label={t('invoiceArAdjustments.cancelAria', { number: a.adjustmentNumber })}>
                        <Ban aria-hidden />
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {closable && (
        <Button variant="outline" className="w-full" disabled={pendingApproval} onClick={() => setConfirmClose(true)}>
          <Scissors aria-hidden />{' '}
          {pendingApproval ? t('invoiceArAdjustments.pending') : t('invoiceArAdjustments.close', { amount: formatRupiah(outstanding) })}
        </Button>
      )}

      <ConfirmDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title={t('invoiceArAdjustments.confirmClose.title')}
        description={t('invoiceArAdjustments.confirmClose.description', { amount: formatRupiah(outstanding) })}
        confirmLabel={t('invoiceArAdjustments.confirmClose.confirm')}
        loading={closing}
        onConfirm={() => onClose?.(outstanding)}
      />
      <ConfirmDialog
        open={cancelId !== null}
        onOpenChange={(o) => !o && setCancelId(null)}
        tone="danger"
        title={t('invoiceArAdjustments.confirmCancel.title')}
        description={t('invoiceArAdjustments.confirmCancel.description')}
        confirmLabel={t('invoiceArAdjustments.confirmCancel.confirm')}
        loading={cancelling}
        onConfirm={() => (cancelId ? onCancel?.(cancelId) : undefined)}
      />
    </div>
  );
}
