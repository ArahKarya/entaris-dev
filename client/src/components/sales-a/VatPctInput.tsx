import { NumberInput } from '@/components/ui/number-input';
import { numberInputClass } from './overlay-classes';
import { VatHintText } from './VatHintText';
import type { VatHint } from './sales-vat';

interface VatPctInputProps {
  label: string;
  value: number;
  onChange: (pct: number) => void;
  hint: VatHint | null;
}

/** VAT rate of one sales line, with what a PKP company should look at. */
export function VatPctInput({ label, value, onChange, hint }: VatPctInputProps) {
  return (
    <div>
      <NumberInput
        step="0.01"
        aria-label={label}
        value={value || ''}
        onChange={(e) => onChange(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
        placeholder="0"
        min={0}
        max={100}
        className={numberInputClass}
      />
      <VatHintText hint={hint} />
    </div>
  );
}
