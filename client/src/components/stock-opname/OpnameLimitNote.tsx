/** Under a counted line that differs: its normal limit, where the rest goes, and the reason that rest needs. */
import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/input';
import { formatNumber } from '@/lib/format';
import { parseCount, qty, type SystemStockRow } from './opnameCount';
import { aboveLimit, needsReason, type OpnameLimits } from './opnameLimit';

const REASON_MAX = 500;

interface Props {
  row: SystemStockRow;
  count: string | undefined;
  limits: OpnameLimits | undefined;
  reason: string;
  onReason: (reason: string) => void;
  readOnly?: boolean;
}

export function OpnameLimitNote({ row, count, limits, reason, onReason, readOnly = false }: Props) {
  const { t } = useTranslation('stockCount');
  const { t: tk } = useTranslation('consignment');
  const actual = parseCount(count);
  const difference = actual === null ? 0 : actual - row.systemStock;
  if (!limits || difference === 0) return readOnly && reason ? <p className="text-xs text-muted-foreground">{t('limit.reasonGiven', { reason })}</p> : null;

  const limit = limits.byItem[row.itemId];
  const above = aboveLimit(difference, limit);
  const kind = difference < 0 ? 'shortage' : 'surplus';
  const amounts = { difference: qty(Math.abs(difference)), above: qty(above), unit: row.unit };
  return (
    <div className="mt-1 max-w-prose space-y-1 text-xs">
      <p className="text-muted-foreground">
        {limit && t(`limit.basis.${limit.basis}`, {
          rate: formatNumber(limit.ratePct, { maxDecimals: 2 }), months: limits.months, count: limit.runCount, limit: qty(limit.limitQty), unit: row.unit,
        })}
        {limit && limit.takenQty > 0 && ` ${t('limit.taken', { taken: qty(limit.takenQty), unit: row.unit })}`}
        {limit && ' '}
        {limit ? t(`limit.${kind}${above > 0 ? 'Above' : 'Within'}`, amounts) : t(`limit.${kind}NoHistory`)}
      </p>
      {limits.everyDifference && <p className="text-muted-foreground">{tk('count.value')}</p>}
      {needsReason(difference, limits, row.itemId) && (readOnly ? reason && <p className="text-foreground">{t('limit.reasonGiven', { reason })}</p> : (
        <>
          <Input
            value={reason}
            maxLength={REASON_MAX}
            onChange={(e) => onReason(e.target.value)}
            aria-label={t('limit.reasonAria', { name: row.name })}
            placeholder={t('limit.reasonPlaceholder')}
          />
          {reason.trim().length < limits.reasonMin && <p className="text-warning-text">{limits.everyDifference ? tk('count.reasonNeeded', { min: limits.reasonMin }) : t('limit.reasonNeeded', { min: limits.reasonMin })}</p>}
        </>
      ))}
    </div>
  );
}
