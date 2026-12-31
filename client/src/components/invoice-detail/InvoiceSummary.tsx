/* eslint-disable @typescript-eslint/no-explicit-any -- API payloads are untyped (same as the legacy drawer) */
/** Totals block (+ deductions net) for InvoiceDetailDrawer. */
import { cn } from '@/lib/utils';
import { formatNumber, formatRupiah } from '@/lib/format';
import type { DeductionsSummary } from '@/lib/invoiceDeductions';
import i18n from '@/i18n';
import { PurchaseVatTotals } from '@/components/purchase/PurchaseVatTotals';
import { storedVatTotals } from '@/components/purchase/purchase-vat';

interface InvoiceSummaryProps {
  invoice: any;
  totalQtyLabel: string;
  subtotal: number;
  taxAmount: number;
  hasPerItemTax: boolean;
  taxPct: number;
  pphAmount: number;
  potongan: number;
  biayaLain: number;
  grandTotal: number;
  deductions: DeductionsSummary;
  netAfterDeductions: number;
}

export function InvoiceSummary({
  invoice,
  totalQtyLabel,
  subtotal,
  taxAmount,
  hasPerItemTax,
  taxPct,
  pphAmount,
  potongan,
  biayaLain,
  grandTotal,
  deductions,
  netAfterDeductions,
}: InvoiceSummaryProps) {
  const vatSplit = storedVatTotals(invoice.items);
  return (
    <div className="border-b border-border px-6 py-4">
      <div className="flex justify-end">
        <div className="w-full space-y-2 sm:w-72">
          {totalQtyLabel && (
            <div className="flex justify-between gap-3 text-sm">
              <span className="text-muted-foreground">{i18n.t('sales:invoiceExtras.totalQty')}</span>
              <span className="tabular-nums text-foreground">{totalQtyLabel}</span>
            </div>
          )}
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">{i18n.t('sales:invoiceExtras.subtotal')}</span>
            <span className="tabular-nums text-foreground">{formatRupiah(subtotal)}</span>
          </div>
          {taxAmount > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">{hasPerItemTax ? i18n.t('sales:invoiceExtras.taxPerItem') : i18n.t('sales:invoiceExtras.tax', { pct: formatNumber(taxPct) })}</span>
              <span className="tabular-nums text-foreground">{formatRupiah(taxAmount)}</span>
            </div>
          )}
          {vatSplit && <dl className="space-y-1"><PurchaseVatTotals totals={vatSplit} /></dl>}
          {pphAmount > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-warning-text">{i18n.t('sales:invoiceExtras.withholdingPerItem')}</span>
              <span className="tabular-nums text-warning-text">− {formatRupiah(pphAmount)}</span>
            </div>
          )}
          {potongan > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-danger-text">{invoice.labelPotongan || i18n.t('sales:invoiceExtras.deduction')}</span>
              <span className="tabular-nums text-danger-text">({formatRupiah(potongan)})</span>
            </div>
          )}
          {biayaLain > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">{invoice.labelBiaya || i18n.t('sales:invoiceExtras.otherCost')}</span>
              <span className="tabular-nums text-foreground">{formatRupiah(biayaLain)}</span>
            </div>
          )}
          <div className="flex items-baseline justify-between border-t border-border pt-2">
            <span className="text-sm font-semibold text-foreground">{i18n.t('sales:invoiceExtras.grandTotal')}</span>
            <span
              className={cn(
                'tabular-nums',
                deductions.total > 0 ? 'text-sm text-muted-foreground line-through' : 'text-lg font-bold text-primary',
              )}
            >
              {formatRupiah(grandTotal)}
            </span>
          </div>
          {deductions.total > 0 && (
            <>
              <div className="space-y-0.5 pt-1">
                {deductions.byAccount.map((d) => (
                  <div key={d.accountNumber} className="flex justify-between text-xs">
                    <span className="text-warning-text">
                      {d.accountNumber} {d.label}
                    </span>
                    <span className="tabular-nums text-warning-text">({formatRupiah(d.total)})</span>
                  </div>
                ))}
              </div>
              <div className="-mx-2 flex items-baseline justify-between rounded border-t border-warning/30 bg-warning-subtle px-2 py-1.5 pt-2">
                <span className="text-sm font-semibold text-warning-text">{i18n.t('sales:invoiceExtras.netAfterDeductions')}</span>
                <span className="text-lg font-bold tabular-nums text-warning-text">{formatRupiah(netAfterDeductions)}</span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
