/** A stock count that waits for approval: the lines with a difference as the server checked them when it was queued. */
import { useTranslation } from 'react-i18next';
import { formatNumber, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { qty } from './opnameCount';

interface Line {
  itemId: string; itemName: string; unit: string; systemStock: string; actualStock: string; difference: string;
  ratePct: string; limitQty: string; aboveQty: string; value: string; reason: string | null;
}
interface Props { payload: { _preview?: { warehouseName: string; ownerName?: string; countedLines: number; lines: Line[] } } }

export function OpnameApprovalSummary({ payload: { _preview: preview } }: Props) {
  const { t } = useTranslation('stockCount');
  const { t: tk } = useTranslation('consignment');
  if (!preview) return null;
  return (
    <div className="space-y-2">
      {preview.ownerName && <p className="text-sm font-medium text-foreground">{tk('count.of', { name: preview.ownerName })}</p>}
      <p className="text-xs text-muted-foreground">{t('approval.counted', { warehouse: preview.warehouseName, count: preview.countedLines, differing: preview.lines.length })}</p>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {preview.lines.map((l) => (
          <li key={l.itemId} className="flex items-start justify-between gap-3 px-3 py-2 text-xs">
            <div className="min-w-0 space-y-0.5">
              <p className="break-words font-medium text-foreground">{l.itemName}</p>
              <p className="num text-muted-foreground">{qty(Number(l.systemStock))} → {qty(Number(l.actualStock))} {l.unit}</p>
              <p className="text-muted-foreground">
                {t('approval.limit', { rate: formatNumber(l.ratePct, { maxDecimals: 2 }), limit: qty(Number(l.limitQty)), above: qty(Math.abs(Number(l.aboveQty))), unit: l.unit })}
              </p>
              {l.reason && <p className="break-words text-foreground">{t('limit.reasonGiven', { reason: l.reason })}</p>}
            </div>
            <div className="num shrink-0 text-right">
              <p className={cn('font-semibold', Number(l.difference) > 0 ? 'text-success-text' : 'text-danger-text')}>
                {Number(l.difference) > 0 ? '+' : ''}{qty(Number(l.difference))} {l.unit}
              </p>
              <p className="text-muted-foreground">{formatRupiah(l.value)}</p>
            </div>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">{t('approval.recheck')}</p>
    </div>
  );
}
