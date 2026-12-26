import type { SyntheticEvent } from 'react';

/** Set by DateInput while the typed text is not a date (it reports '' then, like an emptied field). */
const INVALID_DATE = 'data-date-invalid';
const DATE_FIELDS = `input[${INVALID_DATE}], input[type="date"], input[type="datetime-local"]`;
const SAVE_SCOPE = '[data-date-scope], form, [role="dialog"], [role="alertdialog"]';

const isInvalidDate = (input: HTMLInputElement) => input.hasAttribute(INVALID_DATE) || input.validity.badInput;

/** Focuses the first date in `root` that is not a date; false when there is none. */
export function focusInvalidDate(root: ParentNode): boolean {
  const input = [...root.querySelectorAll<HTMLInputElement>(DATE_FIELDS)].find(isInvalidDate);
  if (!input) return false;
  // Leaving the field shows the message of a half typed date.
  input.focus();
  input.blur();
  input.focus();
  if (!input.hasAttribute(INVALID_DATE)) input.reportValidity?.();
  return true;
}

/**
 * For a save button outside a form: runs `save` only when every date in the same dialog, page or
 * `data-date-scope` element is a date. A form needs nothing for its DateInputs, which stop the submit
 * themselves; a `noValidate` form with native date fields wraps its onSubmit.
 */
export function withValidDates<E extends SyntheticEvent<HTMLElement>>(save: (e: E) => unknown) {
  return (e: E) => {
    if (focusInvalidDate(e.currentTarget.closest(SAVE_SCOPE) ?? document)) {
      e.preventDefault();
      return;
    }
    save(e);
  };
}
