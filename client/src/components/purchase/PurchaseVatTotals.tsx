/** Where the VAT of a purchase goes: "PPN dikreditkan (1.5.3)" and "PPN masuk harga barang". Rows of a <dl>. */
import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';

export function PurchaseVatTotals({ totals }: { totals: { credited: number; inCost: number } }) {
  const { t } = useTranslation('vat');
  return (
    <>
      {(['credited', 'inCost'] as const).map((key) => (
        <div key={key} className="flex justify-between gap-2 text-xs text-muted-foreground">
          <dt className="pl-3">{t(`purchase.totals.${key}`)}</dt>
          <dd className="num">{formatRupiah(totals[key])}</dd>
        </div>
      ))}
    </>
  );
}
