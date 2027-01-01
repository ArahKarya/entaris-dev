import { useTranslation } from 'react-i18next';
import { NumberInput } from '@/components/ui/number-input';
import { numberInputClass } from '@/components/sales-a/overlay-classes';
import type { NotePrice } from './notePrices';

interface NotePriceFieldsProps {
  /** Line number, for the names of the fields. */
  row: number;
  value: NotePrice;
  onChange: (next: NotePrice) => void;
  disabled?: boolean;
  /** False on a day the company is Non PKP: the line has no VAT to type. */
  showVat?: boolean;
}

/** Price, discount and PPN of one Surat Jalan line; empty is allowed until the month is locked. */
export function NotePriceFields({ row, value, onChange, disabled, showVat = true }: NotePriceFieldsProps) {
  const { t } = useTranslation('delivery');
  const field = (key: keyof NotePrice, max?: number) => (
    <label className="min-w-0 text-[11px] text-muted-foreground">
      <span className="mb-0.5 block">{t(`prices.${key}`)}</span>
      <NumberInput
        aria-label={t(`prices.rows.${key}`, { row })}
        value={value[key]}
        min={0}
        max={max}
        step="0.01"
        disabled={disabled}
        onChange={(e) => onChange({ ...value, [key]: e.target.value })}
        className={numberInputClass}
      />
    </label>
  );
  if (!showVat) return <div className="grid grid-cols-[2fr_1fr] gap-2">{field('price')}{field('discount', 100)}</div>;
  return <div className="grid grid-cols-[2fr_1fr_1fr] gap-2">{field('price')}{field('discount', 100)}{field('taxPct', 100)}</div>;
}
