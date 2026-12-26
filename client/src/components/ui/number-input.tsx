import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useSaveGuard } from '@/hooks/useSaveGuard';
import {
  editNumberText,
  marksFor,
  numberToText,
  plainNumber,
  type NumberProblem,
  type NumberReading,
  type NumberRules,
} from '@/lib/numberText';
import { cn } from '@/lib/utils';
import { controlBase } from './styles';

/** What onChange gives: `value` is a plain number ("1500000.5"), or '' while the text cannot be read. */
export interface NumberChangeEvent {
  target: { value: string };
}

export interface NumberInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'defaultValue' | 'onChange' | 'min' | 'max' | 'step'> {
  /** A number or its plain text ("1500000.5"), never formatted text. */
  value: number | string | null | undefined;
  onChange?(event: NumberChangeEvent): void;
  /** Zero or more: no minus can be typed. Other limits are checked by the form. */
  min?: number | string;
  max?: number | string;
  /** Sets the decimals: 1 = whole numbers, "0.01" = two; absent or "any" = no limit. */
  step?: number | string;
  /** False for a year. */
  grouping?: boolean;
  /**
   * Called when the text becomes unreadable (or changes while it is), and with null once it is readable. For a field
   * that can leave the screen while the form stays; see useUnreadableRows.
   */
  onUnreadable?(number: UnreadableNumber | null): void;
  /** What onUnreadable gave before this field left the screen; read when the field is mounted. */
  unreadable?: UnreadableNumber;
}

export interface UnreadableNumber {
  text: string;
  reading: NumberReading;
}

interface Draft {
  text: string;
  reading: NumberReading;
  /** Value given to the form for this text. */
  sent: string;
  /** Value of the form when the text was typed; another value coming from the form replaces the text. */
  seen: string;
}

const EMPTY: NumberReading = { status: 'empty' };

function decimalsOf(step: number | string | undefined): number | undefined {
  if (step === undefined || step === 'any') return undefined;
  return (String(step).split('.')[1] ?? '').length;
}

/** Forms show 0 as an empty field, or an empty field as 0; neither means the form chose another value. */
const comparable = (value: string): string => (value === '' ? '0' : plainNumber(value));

const isUnreadable = (reading: NumberReading): boolean => reading.status === 'partial' || reading.status === 'error';

/** The decimal keypad of iOS has one mark: that of the phone's region, whatever the language of the app. */
function isIos(): boolean {
  const { userAgent, platform, maxTouchPoints } = navigator;
  return /iPhone|iPad|iPod/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
}

function howChanged(event: Event): 'typed' | 'backspace' | 'delete' | 'whole' {
  const { inputType, data } = event as InputEvent;
  if (inputType === 'deleteContentBackward') return 'backspace';
  if (inputType === 'deleteContentForward') return 'delete';
  if (/^(insertText|insertCompositionText|delete|history)/.test(inputType ?? '')) return 'typed';
  if (inputType === 'insertFromPaste' && data && /^\d+$/.test(data)) return 'typed';
  return 'whole';
}

/** Text field that shows `value` in the marks of the interface language and reads them back. */
function useNumberText({ value, onChange, min, step, grouping = true, onUnreadable, unreadable: restored }: NumberInputProps) {
  // Subscribes to the language: the marks follow it.
  useTranslation('common');
  const rules: NumberRules = {
    marks: marksFor(),
    maxDecimals: decimalsOf(step),
    allowNegative: min === undefined || Number(min) < 0,
    grouping,
  };

  const current = comparable(plainNumber(value));
  const [draft, setDraft] = React.useState<Draft | null>(() => (restored ? { ...restored, sent: comparable(''), seen: current } : null));
  const [left, setLeft] = React.useState(restored !== undefined);
  if (draft && current === draft.sent) {
    if (draft.seen !== draft.sent) setDraft({ ...draft, seen: draft.sent });
  } else if (draft && current !== draft.seen) {
    setDraft(null);
  }

  const text = draft ? draft.text : numberToText(value, rules);
  const reading = draft ? draft.reading : EMPTY;

  const report = React.useRef(onUnreadable);
  const reported = React.useRef(restored !== undefined);
  React.useEffect(() => {
    report.current = onUnreadable;
  });
  React.useEffect(() => {
    const now = isUnreadable(reading);
    if (now || reported.current) report.current?.(now ? { text, reading } : null);
    reported.current = now;
  }, [text, reading]);

  const change = (el: HTMLInputElement, event: Event) => {
    const caret = el.selectionStart ?? el.value.length;
    const edit = editNumberText({ before: text, after: el.value, caret, how: howChanged(event) }, rules);
    const plain = edit.reading.status === 'ok' ? edit.reading.value : '';
    setLeft(false);
    setDraft({ text: edit.text, reading: edit.reading, sent: comparable(plain), seen: current });
    onChange?.({ target: { value: plain } });
    return edit.caret;
  };
  const leave = () => {
    setLeft(true);
    if (draft && !isUnreadable(draft.reading)) setDraft(null);
  };

  const problem: NumberProblem | null =
    reading.status === 'error' ? reading.problem : reading.status === 'partial' && left ? 'format' : null;
  return { text, unreadable: isUnreadable(reading), problem, maxDecimals: rules.maxDecimals, change, leave };
}

/**
 * The field for every amount, price, quantity and rate. Indonesian: dot = thousands, comma = decimal; English the
 * other way round. Grouped while typing. Text that cannot be read shows an error under the field, gives the form no
 * value and stops the save buttons of the form or dialog around it (useSaveGuard).
 */
export const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>((props, forwardedRef) => {
  const { className, value, onChange, onBlur, onKeyDown, min, max, step, grouping, inputMode = 'decimal', onUnreadable, unreadable: restored, ...rest } = props;
  const { t } = useTranslation('common');
  const errorId = React.useId();
  const ref = React.useRef<HTMLInputElement>(null);
  const caret = React.useRef<number | null>(null);
  React.useImperativeHandle(forwardedRef, () => ref.current as HTMLInputElement);

  const { text, unreadable, problem, maxDecimals, change, leave } = useNumberText({
    value, onChange, min, step, grouping, onUnreadable, unreadable: restored,
  });
  useSaveGuard(ref, unreadable, leave);

  // The marks move while typing; put the caret back beside the same digit.
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el && caret.current !== null && document.activeElement === el) el.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  return (
    <>
      <input
        autoComplete="off"
        {...rest}
        ref={ref}
        type="text"
        inputMode={inputMode === 'decimal' && maxDecimals !== 0 && isIos() ? 'text' : inputMode}
        data-unreadable={unreadable || undefined}
        value={text}
        aria-invalid={problem ? true : rest['aria-invalid']}
        aria-describedby={[rest['aria-describedby'], problem ? errorId : ''].filter(Boolean).join(' ') || undefined}
        onChange={(e) => {
          caret.current = change(e.currentTarget, e.nativeEvent);
        }}
        onBlur={(e) => {
          leave();
          onBlur?.(e);
        }}
        className={cn(
          'flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger',
          className,
        )}
      />
      {problem && (
        <p id={errorId} role="alert" className="order-last col-span-full w-full text-left text-xs font-medium text-danger-text">
          {t(`numberInput.${problem}`, { text: text.trim(), count: maxDecimals })}
        </p>
      )}
    </>
  );
});
NumberInput.displayName = 'NumberInput';

/** NumberInput with the look of the design-system Input. */
export const FormNumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(({ className, ...props }, ref) => (
  <NumberInput ref={ref} className={cn(controlBase, 'h-10 px-3 py-1 shadow-none md:h-9', className)} {...props} />
));
FormNumberInput.displayName = 'FormNumberInput';
