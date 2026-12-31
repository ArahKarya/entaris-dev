/* eslint-disable @typescript-eslint/no-explicit-any -- API payload of the order is untyped (as in its drawer) */
/**
 * Lines and totals of a Sales Order in its detail drawer. On a phone what is delivered and left stands
 * under the quantity and the price under the item, so the amounts stay in view.
 */
import { CheckCircle2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatRupiah, LOCALE, formatNumber } from '@/lib/format';
import { storedSoPph, storedSoTax } from '@/lib/salesOrderTotals';
import { TableRegion } from './overlay-parts';

const qtyText = (n: number) => n.toLocaleString(LOCALE, { maximumFractionDigits: 3 });

function Remaining({ remaining }: { remaining: number }) {
  const { t } = useTranslation('sales');
  if (remaining < -0.0001) {
    return (
      <span className="font-medium text-info-text" title={t('salesOrderDetailDrawer.items.overDeliveredTitle')}>
        {t('salesOrderDetailDrawer.items.overDelivered', { qty: qtyText(Math.abs(remaining)) })}
      </span>
    );
  }
  if (remaining <= 0.0001) {
    return (
      <span className="text-success-text">
        <CheckCircle2 size={12} className="inline" aria-hidden />
        <span className="sr-only">{t('salesOrderDetailDrawer.items.fullyDelivered')}</span>
      </span>
    );
  }
  return <span className="font-medium text-warning-text">{qtyText(remaining)}</span>;
}

export function SalesOrderLines({ so }: { so: any }) {
  const { t } = useTranslation('sales');
  const th = 'px-3 py-2 text-xs';
  const wide = 'max-sm:hidden';
  return (
    <TableRegion label={t('salesOrderDetailDrawer.items.label')}>
      <table className="w-full text-sm">
        <thead className="bg-muted/50">
          <tr>
            <th scope="col" className={`${th} text-left`}>{t('salesOrderDetailDrawer.items.item')}</th>
            <th scope="col" className={`${th} text-right`}>{t('salesOrderDetailDrawer.items.qty')}</th>
            <th scope="col" className={`${th} text-right ${wide}`}>{t('salesOrderDetailDrawer.items.delivered')}</th>
            <th scope="col" className={`${th} text-right ${wide}`}>{t('salesOrderDetailDrawer.items.remaining')}</th>
            <th scope="col" className={`${th} text-right ${wide}`}>{t('salesOrderDetailDrawer.items.rate')}</th>
            <th scope="col" className={`${th} text-right`}>{t('salesOrderDetailDrawer.items.subtotal')}</th>
          </tr>
        </thead>
        <tbody>
          {(so.items ?? []).map((it: any) => {
            const delivered = Number(it.deliveredQty);
            const remaining = Number(it.quantity) - delivered;
            const rate = formatRupiah(Number(it.rate));
            return (
              <tr key={it.id} className="border-t border-border">
                <td className="px-3 py-2">
                  <p className="break-words font-medium">{it.itemName}</p>
                  {it.inventoryItem && <p className="font-mono text-xs text-muted-foreground">{it.inventoryItem.code}</p>}
                  <p className="text-xs tabular-nums text-muted-foreground sm:hidden">{t('salesDoc.priceEach', { price: rate })}</p>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  <span className="whitespace-nowrap">{qtyText(Number(it.quantity))} {it.unit}</span>
                  <span className="block whitespace-nowrap text-xs text-muted-foreground sm:hidden">
                    {t('salesOrderDetailDrawer.items.deliveredShort', { qty: qtyText(delivered) })}
                    <span className="block">{t('salesOrderDetailDrawer.items.remainingShort')} <Remaining remaining={remaining} /></span>
                  </span>
                </td>
                <td className={`px-3 py-2 text-right tabular-nums ${wide}`}>{qtyText(delivered)}</td>
                <td className={`px-3 py-2 text-right tabular-nums ${wide}`}><Remaining remaining={remaining} /></td>
                <td className={`px-3 py-2 text-right tabular-nums ${wide}`}>{rate}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatRupiah(Number(it.amount))}
                  {Number(it.pphPct) > 0 && (
                    <span className="block whitespace-nowrap text-xs text-muted-foreground">
                      {t('salesOrderDetailDrawer.items.pph', { pct: formatNumber(it.pphPct, { maxDecimals: 2 }) })}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableRegion>
  );
}

export function SalesOrderTotals({ so }: { so: any }) {
  const { t } = useTranslation(['sales', 'vat']);
  const pph = storedSoPph(so);
  const tax = storedSoTax(so);
  const rows = [
    { key: 'subtotal', label: t('salesOrderDetailDrawer.totals.subtotal'), value: formatRupiah(Number(so.subtotal)), show: true },
    { key: 'potongan', label: t('salesOrderDetailDrawer.totals.discount'), value: `−${formatRupiah(Number(so.potongan))}`, show: Number(so.potongan) > 0 },
    { key: 'tax', label: Number(so.taxPct) > 0 ? t('salesOrderDetailDrawer.totals.tax', { pct: formatNumber(so.taxPct, { maxDecimals: 2 }) }) : t('vat:sales.total'), value: formatRupiah(tax), show: tax > 0 },
    { key: 'pph', label: t('salesOrderDetailDrawer.totals.pph'), value: `−${formatRupiah(pph)}`, show: pph > 0 },
    { key: 'biaya', label: t('salesOrderDetailDrawer.totals.otherCosts'), value: formatRupiah(Number(so.biayaLain)), show: Number(so.biayaLain) > 0 },
  ].filter((row) => row.show);
  return (
    <dl className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
      {rows.map((row) => (
        <div key={row.key} className="flex justify-between gap-3">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="tabular-nums">{row.value}</dd>
        </div>
      ))}
      <div className="flex justify-between gap-3 border-t border-border pt-1 font-semibold">
        <dt>{t('salesOrderDetailDrawer.totals.grandTotal')}</dt>
        <dd className="tabular-nums text-primary">{formatRupiah(Number(so.grandTotal))}</dd>
      </div>
    </dl>
  );
}
