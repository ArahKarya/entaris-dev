/**
 * Landed cost an STT takes from purchase invoices (E5-R14, `items[].landedAllocations` of GET
 * /goods-receipts/:id): its own invoice's freight, or a cross-Supplier voucher of e.g. a hauler.
 * While one is active the STT cannot be cancelled (GR_LANDED_COST_ACTIVE).
 */
import { useTranslation } from 'react-i18next';
import { formatRupiah, toNumber } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface ReceiptLandedAllocation {
  id: string;
  basis: 'DPP' | 'QTY' | string;
  amount: string | number;
  isCancelled: boolean;
  revision?: { seq: number } | null;
  purchaseInvoiceItem?: { itemName: string } | null;
  purchaseInvoice: { id: string; invoiceNumber: string; status: string; supplier?: { id: string; name: string } | null };
}

export interface ReceiptLineWithLanded {
  id: string;
  itemName: string;
  landedAllocations?: readonly ReceiptLandedAllocation[] | null;
}

interface ReceiptLandedCostsProps {
  lines: readonly ReceiptLineWithLanded[];
}

const th = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground';

export function ReceiptLandedCosts({ lines }: ReceiptLandedCostsProps) {
  const { t } = useTranslation('purchasing');
  const rows = lines.flatMap((line) => (line.landedAllocations ?? []).map((a) => ({ line, a })));
  if (rows.length === 0) return null;
  const active = rows.filter(({ a }) => !a.isCancelled).reduce((s, { a }) => s + (toNumber(a.amount) ?? 0), 0);
  return (
    <section aria-labelledby="receipt-landed-costs">
      <h3 id="receipt-landed-costs" className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('receiptLanded.title')}
      </h3>
      <div
        role="region"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        aria-label={t('receiptLanded.table')}
        className="overflow-x-auto rounded-xl border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <table className="w-full min-w-[34rem] text-sm">
          <thead className="border-b border-border bg-muted">
            <tr>
              <th scope="col" className={cn(th, 'text-left')}>{t('receiptLanded.columns.invoice')}</th>
              <th scope="col" className={cn(th, 'text-left')}>{t('receiptLanded.columns.cost')}</th>
              <th scope="col" className={cn(th, 'text-left')}>{t('receiptLanded.columns.line')}</th>
              <th scope="col" className={cn(th, 'text-center')}>{t('receiptLanded.columns.basis')}</th>
              <th scope="col" className={cn(th, 'text-right')}>{t('receiptLanded.columns.amount')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ line, a }) => (
              <tr key={a.id} className={cn('border-b border-border last:border-0', a.isCancelled && 'opacity-70')}>
                <td className="px-3 py-2.5 text-xs">
                  <span className="block font-mono font-medium text-foreground">{a.purchaseInvoice.invoiceNumber}</span>
                  <span className="block text-muted-foreground">{a.purchaseInvoice.supplier?.name ?? '—'}</span>
                </td>
                <td className="px-3 py-2.5 text-xs text-foreground">
                  {a.purchaseInvoiceItem?.itemName ?? t('receiptLanded.otherCosts')}
                  {a.revision && <span className="ml-1.5 text-muted-foreground">{t('receiptLanded.revision', { seq: a.revision.seq })}</span>}
                  {a.isCancelled && <span className="ml-1.5 rounded-sm border border-border px-1.5 text-muted-foreground">{t('receiptLanded.cancelled')}</span>}
                </td>
                <td className="px-3 py-2.5 text-xs text-muted-foreground">{line.itemName}</td>
                <td className="px-3 py-2.5 text-center text-xs text-muted-foreground">{a.basis}</td>
                <td className={cn('num px-3 py-2.5 text-right text-xs font-medium text-foreground', a.isCancelled && 'line-through')}>
                  {formatRupiah(toNumber(a.amount) ?? 0)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">{t('receiptLanded.activeTotal', { amount: formatRupiah(active) })}</p>
    </section>
  );
}
