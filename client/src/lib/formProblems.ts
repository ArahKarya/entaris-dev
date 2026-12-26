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
/** A save that has not started by now was refused by the form itself. */
const START_MS = 150;

let stopWaiting = () => {};

/** Messages an earlier save was refused with. Many forms keep that message, so the same refusal changes nothing. */
const shown = new WeakSet<Element>();

const isRunning = (button: HTMLButtonElement) => button.disabled || button.getAttribute('aria-busy') === 'true';

function show(el: Element, button: HTMLElement): void {
  if (el.matches(MESSAGE)) shown.add(el);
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
  const before = new Map([...root.querySelectorAll(MESSAGE)].map((el) => [el, el.textContent]));
  const isVisible = (el: Element) => !el.closest('[aria-hidden="true"], [hidden]');
  const isNew = (el: Element) => before.get(el) !== el.textContent && isVisible(el);
  const find = () => [...root.querySelectorAll(PROBLEM)].find((el) => (el.matches('[aria-invalid="true"]') ? !el.closest('[aria-hidden="true"]') : isNew(el)));

  /** The run is over without a new message: the one of the last refusal still holds. */
  const repeat = () => {
    if (!root.isConnected || root.dataset.state === 'closed') return;
    const message = [...root.querySelectorAll(MESSAGE)].find((el) => shown.has(el) && isVisible(el));
    if (message) show(message, button);
  };

  let ran = false;
  const observer = new MutationObserver(() => {
    const message = [...root.querySelectorAll(MESSAGE)].find(isNew);
    if (message) {
      stopWaiting();
      show(message, button);
    } else if (isRunning(button)) ran = true;
    else if (ran) {
      ran = false;
      repeat();
    }
  });
  const now = setTimeout(() => {
    const problem = root.isConnected ? find() : undefined;
    if (problem) {
      stopWaiting();
      show(problem, button);
      return;
    }
    ran = isRunning(button);
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    observer.observe(button, { attributes: true, attributeFilter: ['aria-busy', 'disabled'] });
  });
  const started = setTimeout(() => !ran && repeat(), START_MS);
  const limit = setTimeout(() => stopWaiting(), WAIT_MS);
  // Typing again: the person is no longer waiting for the answer.
  const typing = () => stopWaiting();
  root.addEventListener('input', typing, true);
  stopWaiting = () => {
    clearTimeout(now);
    clearTimeout(started);
    clearTimeout(limit);
    observer.disconnect();
    root.removeEventListener('input', typing, true);
    stopWaiting = () => {};
  };
}
