/**
 * Landed-cost allocations of a purchase invoice (E5-R14, `landedAllocations` of GET
 * /purchase/invoices/:id): per landed-cost line (or biayaLain) and target STT line, what it gave
 * that line, by DPP or QTY. Targets of another Supplier come from a cross-Supplier voucher.
 */
import { useTranslation } from 'react-i18next';
import { formatDate, formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface InvoiceLandedAllocation {
  id: string;
  purchaseInvoiceItemId: string | null;
  basis: 'DPP' | 'QTY' | string;
  basisValue: string | number;
  amount: string | number;
  isCancelled: boolean;
  revision?: { seq: number } | null;
  goodsReceiptItem: {
    id: string;
    itemName: string;
    quantity: string | number;
    unit: string;
    goodsReceipt: { id: string; sttNumber: string; date: string; partyId?: string; supplier?: { id: string; name: string } | null };
  };
}

interface InvoiceLandedAllocationsProps {
  allocations: readonly InvoiceLandedAllocation[];
  /** The invoice's lines, to name the landed-cost line of each row. */
  items: ReadonlyArray<{ id: string; itemName?: string | null }>;
  /** The invoice's Supplier: targets of anyone else are marked. */
  partyId?: string | null;
}

const money = (v: string | number) => toNumber(v) ?? 0;

export function InvoiceLandedAllocations({ allocations, items, partyId }: InvoiceLandedAllocationsProps) {
  const { t } = useTranslation('purchasing');
  if (allocations.length === 0) return null;
  const lineName = new Map(items.map((i) => [i.id, i.itemName ?? '']));
  const active = allocations.filter((a) => !a.isCancelled).reduce((s, a) => s + money(a.amount), 0);
  return (
    <section aria-labelledby="invoice-landed-allocations">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="invoice-landed-allocations" className="text-sm font-semibold text-foreground">{t('landedAllocations.title')}</h3>
        <span className="num text-xs text-muted-foreground">{t('landedAllocations.activeTotal', { amount: formatRupiah(active) })}</span>
      </div>
      <ul className="space-y-2">
        {allocations.map((a) => {
          const target = a.goodsReceiptItem;
          const stt = target.goodsReceipt;
          const otherSupplier = !!partyId && !!stt.supplier && stt.supplier.id !== partyId;
          const source = a.purchaseInvoiceItemId ? (lineName.get(a.purchaseInvoiceItemId) || '—') : t('landedAllocations.otherCosts');
          return (
            <li key={a.id} className={cn('rounded-lg border border-border p-3 text-xs', a.isCancelled && 'opacity-70')}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 font-medium text-foreground">
                  {source} → <span className="font-mono">{stt.sttNumber}</span> · {target.itemName}
                </span>
                <span className={cn('num font-semibold tabular-nums', a.isCancelled && 'line-through')}>{formatRupiah(money(a.amount))}</span>
              </div>
              <p className="mt-0.5 text-muted-foreground">
                {formatDate(stt.date)}
                {stt.supplier?.name ? ` · ${stt.supplier.name}` : ''}
                {otherSupplier && <span className="ml-2 rounded-sm border border-border px-1.5">{t('landedAllocations.otherSupplier')}</span>}
                {a.revision && <span className="ml-2 rounded-sm border border-border px-1.5">{t('landedAllocations.revision', { seq: a.revision.seq })}</span>}
                {a.isCancelled && <span className="ml-2 rounded-sm border border-border px-1.5">{t('landedAllocations.cancelled')}</span>}
              </p>
              <p className="mt-0.5 text-muted-foreground">
                {a.basis === 'QTY'
                  ? t('landedAllocations.basisQty', { qty: formatNumber(money(a.basisValue), { maxDecimals: 3 }), unit: target.unit })
                  : t('landedAllocations.basisDpp', { amount: formatRupiah(money(a.basisValue)) })}
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
