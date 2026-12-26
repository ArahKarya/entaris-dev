/**
 * Lines and totals of a quotation or proforma in its detail drawer. On a phone the price moves under
 * the item name, so nothing has to be scrolled sideways.
 */
import { useTranslation } from 'react-i18next';
import { formatNumber, formatRupiah } from '@/lib/format';
import { TableRegion } from './overlay-parts';

type Money = number | string;

export interface SalesDocLine {
  id: string;
  itemName: string;
  description?: string | null;
  quantity: Money;
  unit?: string | null;
  rate: Money;
  amount: Money;
  taxPct?: Money | null;
  pphPct?: Money | null;
}

export interface SalesDocAmounts {
  subtotal: Money;
  potongan?: Money | null;
  labelPotongan?: string | null;
  biayaLain?: Money | null;
  labelBiaya?: string | null;
  grandTotal: Money;
  items?: readonly SalesDocLine[] | null;
}

export function SalesDocLines({ items, label }: { items: readonly SalesDocLine[]; label: string }) {
  const { t } = useTranslation('sales');
  return (
    <TableRegion label={label}>
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-border text-muted-foreground">
            <th scope="col" className="px-2 py-1.5 text-left">{t('salesDoc.item')}</th>
            <th scope="col" className="px-2 py-1.5 text-right">{t('salesDoc.qty')}</th>
            <th scope="col" className="px-2 py-1.5 text-right max-sm:hidden">{t('salesDoc.price')}</th>
            <th scope="col" className="px-2 py-1.5 text-right">{t('salesDoc.amount')}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => {
            const price = formatRupiah(Number(it.rate));
            return (
              <tr key={it.id} className="border-b border-border/50">
                <td className="px-2 py-1.5">
                  <p className="break-words font-medium text-foreground">{it.itemName}</p>
                  {it.description && <p className="break-words text-[11px] text-muted-foreground">{it.description}</p>}
                  <p className="text-[11px] tabular-nums text-muted-foreground sm:hidden">{t('salesDoc.priceEach', { price })}</p>
                </td>
                <td className="whitespace-nowrap px-2 text-right tabular-nums">{formatNumber(Number(it.quantity), { maxDecimals: 3 })} {it.unit}</td>
                <td className="px-2 text-right tabular-nums max-sm:hidden">{price}</td>
                <td className="px-2 text-right font-semibold tabular-nums">{formatRupiah(Number(it.amount))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableRegion>
  );
}

/** Subtotal to grand total with every step between them, computed per line like the PDF. */
export function SalesDocTotals({ doc }: { doc: SalesDocAmounts }) {
  const { t } = useTranslation('sales');
  const share = (pct: 'taxPct' | 'pphPct') => (doc.items ?? []).reduce((sum, it) => sum + (Number(it.amount) * Number(it[pct] ?? 0)) / 100, 0);
  const potongan = Number(doc.potongan ?? 0);
  const rows = [
    { key: 'subtotal', label: t('salesDoc.subtotal'), value: Number(doc.subtotal), always: true },
    { key: 'vat', label: t('salesDoc.vat'), value: share('taxPct') },
    { key: 'pph', label: t('salesDoc.pph'), value: -share('pphPct') },
    { key: 'potongan', label: doc.labelPotongan || t('salesDoc.discount'), value: -potongan },
    { key: 'biaya', label: doc.labelBiaya || t('salesDoc.otherCosts'), value: Number(doc.biayaLain ?? 0) },
  ].filter((row) => row.always || row.value !== 0);
  return (
    <dl aria-label={t('salesDoc.totals')} className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
      {rows.map((row) => (
        <div key={row.key} className="flex justify-between gap-3">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="tabular-nums">{row.value < 0 ? '−' : ''}{formatRupiah(Math.abs(row.value))}</dd>
        </div>
      ))}
      <div className="flex justify-between gap-3 border-t border-border pt-1 font-bold">
        <dt>{t('salesDoc.grandTotal')}</dt>
        <dd className="tabular-nums text-primary">{formatRupiah(Number(doc.grandTotal))}</dd>
      </div>
    </dl>
  );
}
