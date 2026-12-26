import type * as React from 'react';
import { FormNumberInput } from '@/components/ui/number-input';
import { cn } from '@/lib/utils';

interface RupiahFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'min' | 'max' | 'step'> {
  value: number;
  onChange: (value: number) => void;
}

/** Rupiah amount of zero or more, with cents; an empty field is 0. */
export function RupiahField({ value, onChange, className, placeholder = '0', ...rest }: RupiahFieldProps) {
  return (
    <FormNumberInput
      {...rest}
      min={0}
      step="0.01"
      placeholder={placeholder}
      value={value || ''}
      className={cn('num text-right', className)}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}
