/** Status chip + payment progress for InvoiceDetailDrawer. */
import { AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatRupiah } from '@/lib/format';
import { StatusBadge } from '@/components/shared';
import i18n from '@/i18n';

interface InvoiceStatusProgressProps {
  isSales: boolean;
  status: string;
  isOverdue: boolean;
  paidAmount: number;
  grandTotal: number;
  paidPct: number;
  outstanding: number;
  paidFromCash: number;
  paidFromDeposit: number;
  /** Settled by active returns, not received. */
  paidFromReturns?: number;
  /** Active receivable adjustments (Tutup sisa): settled but not received. */
  paidFromAdjustment?: number;
}

export function InvoiceStatusProgress({
  isSales,
  status,
  isOverdue,
  paidAmount,
  grandTotal,
  paidPct,
  outstanding,
  paidFromCash,
  paidFromDeposit,
  paidFromReturns = 0,
  paidFromAdjustment = 0,
}: InvoiceStatusProgressProps) {
  const cancelled = status === 'Cancelled';
  const settled = paidAmount + paidFromReturns + paidFromAdjustment;
  return (
    <div className="border-b border-border px-6 pb-4 pt-5">
      <div className={cn('flex items-center justify-between', !cancelled && 'mb-3')}>
        <StatusBadge status={status} docType={isSales ? 'sales_invoice' : 'purchase_invoice'} />
        {isOverdue && (
          <span className="inline-flex items-center gap-1 rounded-sm bg-danger-subtle px-2 py-0.5 text-xs font-medium text-danger-text">
            <AlertTriangle size={11} aria-hidden /> {i18n.t('sales:invoiceExtras.overdue')}
          </span>
        )}
      </div>
      {/* A cancelled invoice is neither paid nor owed. */}
      {!cancelled && <div className="space-y-1.5">
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">{i18n.t('sales:invoiceExtras.payment')}</span>
          <span className="font-medium tabular-nums text-foreground">
            {formatRupiah(paidAmount)} / {formatRupiah(grandTotal)}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label={i18n.t('sales:invoiceExtras.paidPercent')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(paidPct, 100)}
          className="h-2 w-full overflow-hidden rounded-sm bg-muted"
        >
          <div
            className={cn('h-full rounded-sm transition-all', paidPct >= 100 || (outstanding <= 0 && settled > 0) ? 'bg-success' : paidPct > 0 ? 'bg-warning' : 'bg-border')}
            style={{ width: `${Math.min(paidPct, 100)}%` }}
          />
        </div>
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>{grandTotal === 0 ? i18n.t('sales:invoiceExtras.free') : i18n.t('sales:invoiceExtras.paidShare', { pct: paidPct })}</span>
          {outstanding > 0 && <span className="font-medium text-danger-text">{i18n.t('sales:invoiceExtras.remaining')}: {formatRupiah(outstanding)}</span>}
        </div>
        {settled > 0 && (
          <div className="flex flex-wrap items-center gap-3 pt-1 text-xs text-muted-foreground">
            {paidFromCash > 0 && (
              <span>{i18n.t('sales:invoiceExtras.cashBank')}: <span className="tabular-nums text-foreground">{formatRupiah(paidFromCash)}</span></span>
            )}
            {paidFromDeposit > 0 && (
              <span>{i18n.t('sales:invoiceExtras.deposit')}: <span className="tabular-nums text-foreground">{formatRupiah(paidFromDeposit)}</span></span>
            )}
            {paidFromReturns > 0 && (
              <span>
                {i18n.t('sales:invoiceExtras.returned')}: <span className="tabular-nums text-foreground">{formatRupiah(paidFromReturns)}</span>
              </span>
            )}
            {paidFromAdjustment > 0 && (
              <span>
                {i18n.t('sales:invoiceExtras.arAdjustment')}: <span className="tabular-nums text-foreground">{formatRupiah(paidFromAdjustment)}</span>
              </span>
            )}
          </div>
        )}
      </div>}
    </div>
  );
}
