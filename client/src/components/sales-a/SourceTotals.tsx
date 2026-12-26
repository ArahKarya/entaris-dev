import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';

export interface SourceTotalRow {
  key: string;
  /** "Total Sales Order PSN-..." */
  label: string;
  amount: number;
}

interface SourceTotalsProps {
  sources: SourceTotalRow[];
  /** What the new document should come to; left out when it takes the sources whole. */
  part?: number;
  total: number;
}

/** Totals of the source documents next to the total of the document being made, and the difference. */
export function SourceTotals({ sources, part, total }: SourceTotalsProps) {
  const { t } = useTranslation('sales');
  if (sources.length === 0) return null;
  const whole = sources.reduce((sum, s) => sum + s.amount, 0);
  const expected = part ?? whole;
  const difference = total - expected;
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="source-totals">
      {sources.map((s) => (
        <div key={s.key} className="flex justify-between gap-3">
          <span>{s.label}</span>
          <span className="shrink-0 tabular-nums">{formatRupiah(s.amount)}</span>
        </div>
      ))}
      {Math.abs(expected - whole) >= 1 && (
        <div className="flex justify-between gap-3">
          <span>{t('sourceTotals.part')}</span>
          <span className="shrink-0 tabular-nums">{formatRupiah(expected)}</span>
        </div>
      )}
      {Math.abs(difference) >= 1 && (
        <p role="status" className="font-medium text-warning-text">
          {t(difference > 0 ? 'sourceTotals.higher' : 'sourceTotals.lower', { amount: formatRupiah(Math.abs(difference)) })}
        </p>
      )}
    </div>
  );
}
