import { useEffect, useId, useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useTranslation } from 'react-i18next';
import { focusInvalidDate } from './valid-dates';

type DateInputProps = {
  id?: string;
  value: string;
  onChange: (isoDate: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  required?: boolean;
  min?: string;
  max?: string;
  /**
   * Called with the text when it is not a date (and when it changes while it is not), and with null once it is one.
   * For a list that can take the field off the screen; see useUnreadableRows.
   */
  onInvalid?: (text: string | null) => void;
  'aria-label'?: string;
  /** Set by Field so the hint and error are announced with the text input. */
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
};

const DISPLAY_LENGTH = 'dd/mm/yyyy'.length;

function isoToDisplay(iso: string): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function displayToIso(display: string): string {
  const parts = display.split('/');
  if (parts.length !== 3) return '';
  const [dd, mm, yyyy] = parts;
  if (dd.length !== 2 || mm.length !== 2 || yyyy.length !== 4) return '';
  const day = Number(dd);
  const month = Number(mm);
  const year = Number(yyyy);
  if (!Number.isFinite(day) || !Number.isFinite(month) || !Number.isFinite(year)) return '';
  if (month < 1 || month > 12) return '';
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return '';
  }
  return `${yyyy}-${mm}-${dd}`;
}

function autoFormat(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

/**
 * Text that is not a date reports '' like an emptied field, so it must never be saved: the field says
 * so and stops the submit of its form. A save button outside a form uses `withValidDates`.
 */
export function DateInput({
  id,
  value,
  onChange,
  placeholder,
  disabled,
  className,
  required,
  min,
  max,
  onInvalid,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
}: DateInputProps) {
  const { t } = useTranslation('common');
  const [display, setDisplay] = useState(() => isoToDisplay(value));
  const [prevValue, setPrevValue] = useState(value);
  const nativeRef = useRef<HTMLInputElement>(null);

  if (value !== prevValue) {
    setPrevValue(value);
    if (value !== displayToIso(display)) {
      setDisplay(isoToDisplay(value));
    }
  }

  const invalid = display !== '' && displayToIso(display) === '';
  const [left, setLeft] = useState(false);
  if (left && !invalid) setLeft(false);
  const showInvalid = invalid && (left || display.length === DISPLAY_LENGTH);
  const messageId = useId();
  const textRef = useRef<HTMLInputElement>(null);

  const report = useRef(onInvalid);
  const reported = useRef(false);
  useEffect(() => {
    report.current = onInvalid;
  });
  useEffect(() => {
    if (invalid || reported.current) report.current?.(invalid ? display : null);
    reported.current = invalid;
  }, [invalid, display]);

  useEffect(() => {
    const form = textRef.current?.form;
    if (!form || !invalid) return;
    const stopSubmit = (e: Event) => {
      if (!focusInvalidDate(form)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    form.addEventListener('submit', stopSubmit, true);
    return () => form.removeEventListener('submit', stopSubmit, true);
  }, [invalid]);

  function handleChange(raw: string) {
    const formatted = autoFormat(raw);
    setDisplay(formatted);
    const iso = displayToIso(formatted);
    if (iso !== value) {
      onChange(iso);
    }
  }

  function handleBlur() {
    setLeft(invalid);
    // An emptied field whose page kept its date shows that date again, so the screen never differs from what is saved.
    if (display === '' && value) setDisplay(isoToDisplay(value));
  }

  function openNativePicker() {
    const el = nativeRef.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') {
      try {
        el.showPicker();
      } catch {
        el.focus();
      }
    } else {
      el.focus();
    }
  }

  return (
    <div className={className}>
      <div className="relative">
        <Input
          ref={textRef}
          id={id}
          type="text"
          inputMode="numeric"
          placeholder={placeholder ?? t('dateInput.placeholder')}
          value={display}
          onChange={(e) => handleChange(e.target.value)}
          disabled={disabled}
          required={required}
          onBlur={handleBlur}
          aria-label={ariaLabel}
          aria-describedby={[ariaDescribedBy, showInvalid && messageId].filter(Boolean).join(' ') || undefined}
          aria-invalid={showInvalid || ariaInvalid}
          data-date-invalid={invalid ? '' : undefined}
          autoComplete="off"
          maxLength={DISPLAY_LENGTH}
          className="pr-9"
        />
        <button
          type="button"
          onClick={openNativePicker}
          disabled={disabled}
          className="absolute inset-y-0 right-0 flex items-center px-2 text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={t('dateInput.openPicker')}
          tabIndex={-1}
        >
          <CalendarDays className="size-4" />
        </button>
        <input
          ref={nativeRef}
          type="date"
          value={value}
          onChange={(e) => {
            const iso = e.target.value;
            // Cleared: keeps the text until the page takes the empty value (synced above).
            setDisplay(isoToDisplay(iso || value));
            onChange(iso);
          }}
          min={min}
          max={max}
          tabIndex={-1}
          aria-hidden
          className="pointer-events-none absolute inset-0 size-0 opacity-0"
        />
      </div>
      {showInvalid && (
        <p id={messageId} role="alert" className="mt-1 text-xs font-medium text-danger-text">
          {t('dateInput.invalid')}
        </p>
      )}
    </div>
  );
}
