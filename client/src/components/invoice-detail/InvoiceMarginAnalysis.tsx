/* eslint-disable @typescript-eslint/no-explicit-any -- API payloads are untyped (same as the legacy drawer) */
/**
 * Sales margin analysis (material at average cost vs full COGS), shown when at least one
 * line has unitCostLoaded from a batch pick.
 */
import { cn } from '@/lib/utils';
import { formatPercentPoints, formatRupiah } from '@/lib/format';
import {
  TableRegion,
} from '@/components/sales-a/overlay-parts';
import i18n from '@/i18n';

export function InvoiceMarginAnalysis({ items }: { items: any[] }) {
  const productLines = items.filter((i: any) => i.inventoryItemId);
  if (productLines.length === 0) return null;
  const lineWithLoaded = productLines.filter((i: any) => i.unitCostLoaded != null);
  if (lineWithLoaded.length === 0) return null;
  const totalRev = productLines.reduce((s: number, i: any) => s + Number(i.amount), 0);
  const materialCost = productLines.reduce(
    (s: number, i: any) => s + Number(i.quantity) * Number(i.inventoryItem?.averageCost ?? 0),
    0,
  );
  const loadedCost = productLines.reduce(
    (s: number, i: any) =>
      s + Number(i.quantity) * Number(i.unitCostLoaded ?? i.inventoryItem?.averageCost ?? 0),
    0,
  );
  const matMargin = totalRev - materialCost;
  const loadMargin = totalRev - loadedCost;
  const matPct = totalRev > 0 ? (matMargin / totalRev) * 100 : 0;
  const loadPct = totalRev > 0 ? (loadMargin / totalRev) * 100 : 0;
  return (
    <div className="border-b border-border px-6 py-4">
      <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-success-text">
        {i18n.t('sales:invoiceExtras.marginTracked', { tracked: lineWithLoaded.length, total: productLines.length })}
      </h3>
      <TableRegion label={i18n.t('sales:invoiceExtras.marginAnalysis')} className="border-success/30 bg-success-subtle/30">
        <table className="w-full min-w-[420px] text-xs">
          <thead>
            <tr className="border-b border-success/30 bg-success-subtle text-success-text">
              <th scope="col" className="px-3 py-1.5 text-left font-semibold">{i18n.t('sales:invoiceExtras.margin.basis')}</th>
              <th scope="col" className="px-3 py-1.5 text-right font-semibold">{i18n.t('sales:invoiceExtras.margin.revenue')}</th>
              <th scope="col" className="px-3 py-1.5 text-right font-semibold">{i18n.t('sales:invoiceExtras.margin.cogs')}</th>
              <th scope="col" className="px-3 py-1.5 text-right font-semibold">{i18n.t('sales:invoiceExtras.margin.margin')}</th>
              <th scope="col" className="px-3 py-1.5 text-right font-semibold">%</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-success/20">
              <th scope="row" className="px-3 py-1.5 text-left font-normal text-foreground">{i18n.t('sales:invoiceExtras.margin.material')}</th>
              <td className="px-3 py-1.5 text-right tabular-nums">{formatRupiah(totalRev)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{formatRupiah(materialCost)}</td>
              <td className={cn('px-3 py-1.5 text-right tabular-nums', matMargin >= 0 ? 'text-success-text' : 'text-danger-text')}>
                {formatRupiah(matMargin)}
              </td>
              <td className="px-3 py-1.5 text-right tabular-nums">{formatPercentPoints(matPct)}</td>
            </tr>
            <tr className="bg-success-subtle/50">
              <th scope="row" className="px-3 py-1.5 text-left font-medium text-foreground">{i18n.t('sales:invoiceExtras.margin.full')}</th>
              <td className="px-3 py-1.5 text-right tabular-nums">{formatRupiah(totalRev)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{formatRupiah(loadedCost)}</td>
              <td className={cn('px-3 py-1.5 text-right font-semibold tabular-nums', loadMargin >= 0 ? 'text-success-text' : 'text-danger-text')}>
                {formatRupiah(loadMargin)}
              </td>
              <td className="px-3 py-1.5 text-right font-semibold tabular-nums">{formatPercentPoints(loadPct)}</td>
            </tr>
          </tbody>
        </table>
      </TableRegion>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {i18n.t('sales:invoiceExtras.margin.note')}
      </p>
    </div>
  );
}
