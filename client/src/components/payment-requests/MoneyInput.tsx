import { FormNumberInput, type NumberInputProps } from '@/components/ui/number-input';
import { cn } from '@/lib/utils';

interface MoneyInputProps extends Pick<NumberInputProps, 'unreadable' | 'onUnreadable' | 'onBlur'> {
  id?: string;
  value: number | null;
  onChange: (value: number | null) => void;
  className?: string;
  'aria-label'?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
  required?: boolean;
  disabled?: boolean;
}

/** Rupiah amount of zero or more, with cents; null while empty or unreadable. */
export function MoneyInput({ value, onChange, className, ...props }: MoneyInputProps) {
  return (
    <FormNumberInput
      {...props}
      min={0}
      step="0.01"
      className={cn('num text-right', className)}
      value={value}
      onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
      placeholder="0"
    />
  );
}
