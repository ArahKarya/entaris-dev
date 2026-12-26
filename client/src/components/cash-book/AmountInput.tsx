import { useRef, type FocusEvent } from 'react';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import type { NumberInputProps } from '@/components/ui/number-input';

interface AmountInputProps extends Pick<NumberInputProps, 'unreadable' | 'onUnreadable'> {
  value: number;
  /** Called with amounts above zero only. */
  onChange: (amount: number) => void;
  className?: string;
  'aria-label': string;
}

/**
 * Amount of a row, never empty or zero. The page gets every amount while it is typed, so a field left empty or at
 * zero goes back to the amount from before the edit; without that the last deleted digit would stay as the amount.
 */
export function AmountInput({ value, onChange, ...props }: AmountInputProps) {
  const before = useRef<number | null>(null);
  const typed = useRef<number | null>(null);

  const change = (amount: number | null) => {
    before.current ??= value;
    typed.current = amount;
    if (amount) onChange(amount);
  };
  const leave = (e: FocusEvent<HTMLInputElement>) => {
    // Text that cannot be read stays, with its error: the edit goes on.
    if (before.current === null || e.currentTarget.hasAttribute('data-unreadable')) return;
    if (!typed.current) onChange(before.current);
    before.current = null;
  };

  return <MoneyInput {...props} value={value} onChange={change} onBlur={leave} />;
}
