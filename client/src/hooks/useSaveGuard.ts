import { useEffect, useRef, type RefObject } from 'react';

/** Save actions: submit buttons, primary buttons, and any other button marked with `data-saves` (such as "Save draft"). */
const SAVES = '[type="submit"], [data-variant="primary"], [data-saves]';
const DIALOG = '[role="dialog"], [role="alertdialog"]';

/**
 * While `active`, stops every save of the form or dialog around the field and brings the person back to it. Without
 * this a field with unreadable text would be saved as empty or zero. Cancel, close and row buttons keep working.
 */
export function useSaveGuard(field: RefObject<HTMLInputElement | null>, active: boolean, onStopped: () => void): void {
  const stopped = useRef(onStopped);
  useEffect(() => {
    stopped.current = onStopped;
  });

  useEffect(() => {
    if (!active) return;
    const sameForm = (form: HTMLFormElement | null) => !form || !field.current?.form || form === field.current.form;
    const sameDialog = (el: Element) => el.closest(DIALOG) === field.current?.closest(DIALOG);

    const stop = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      field.current?.focus();
      stopped.current();
    };
    const onSubmit = (event: Event) => {
      const form = event.target as HTMLFormElement;
      if (field.current && !field.current.disabled && sameDialog(form) && sameForm(form)) stop(event);
    };
    const onClick = (event: Event) => {
      const button = event.target instanceof Element ? event.target.closest('button') : null;
      if (!button || !field.current || field.current.disabled) return;
      // aria-pressed marks a choice drawn as a button, not a save.
      if (!button.matches(SAVES) || button.hasAttribute('aria-pressed')) return;
      if (sameDialog(button) && sameForm(button.form)) stop(event);
    };

    document.addEventListener('submit', onSubmit, true);
    document.addEventListener('click', onClick, true);
    return () => {
      document.removeEventListener('submit', onSubmit, true);
      document.removeEventListener('click', onClick, true);
    };
  }, [active, field]);
}
