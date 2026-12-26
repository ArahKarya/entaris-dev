/**
 * After a save button is pressed, brings what stops the save into view (audit 26): the first marked field,
 * or a message that appears, also when it is the server's answer. Long forms scroll, so without this
 * nothing seems to happen.
 */
import { scrollBehavior } from './motion';

const SCOPE = 'form, [role="dialog"], [role="alertdialog"], [data-date-scope], #main-content';
const MESSAGE = '[role="alert"]';
const PROBLEM = `[aria-invalid="true"], ${MESSAGE}`;
/** A request that takes longer than this is no longer waited for. */
const WAIT_MS = 60_000;

let stopWaiting = () => {};

function show(el: Element, button: HTMLElement): void {
  el.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
  const active = document.activeElement;
  // The form may have moved the focus to a field already.
  if (el instanceof HTMLElement && el.matches('[aria-invalid="true"]') && (active === button || active === document.body)) {
    el.focus({ preventScroll: true });
  }
}

/** Call when a save button is pressed, before the form handles it. */
export function revealProblemsOf(button: HTMLButtonElement): void {
  stopWaiting();
  const form: HTMLElement | null = button.form ?? button.closest<HTMLElement>(SCOPE);
  // Some forms show their message beside the form element, in the same dialog.
  const root = form?.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? form;
  if (!root) return;
  const before = new Set(root.querySelectorAll(MESSAGE));
  const isNew = (el: Element) => !before.has(el) && !el.closest('[aria-hidden="true"], [hidden]');
  const find = () => [...root.querySelectorAll(PROBLEM)].find((el) => (el.matches('[aria-invalid="true"]') ? !el.closest('[aria-hidden="true"]') : isNew(el)));

  const observer = new MutationObserver(() => {
    const message = [...root.querySelectorAll(MESSAGE)].find(isNew);
    if (!message) return;
    stopWaiting();
    show(message, button);
  });
  const now = setTimeout(() => {
    const problem = root.isConnected ? find() : undefined;
    if (problem) {
      stopWaiting();
      show(problem, button);
    } else observer.observe(root, { childList: true, subtree: true });
  });
  const limit = setTimeout(() => stopWaiting(), WAIT_MS);
  // Typing again: the person is no longer waiting for the answer.
  const typing = () => stopWaiting();
  root.addEventListener('input', typing, true);
  stopWaiting = () => {
    clearTimeout(now);
    clearTimeout(limit);
    observer.disconnect();
    root.removeEventListener('input', typing, true);
    stopWaiting = () => {};
  };
}
