/** Two presses closer together than this, with nothing done in between, are one double click. */
const DOUBLE_PRESS_MS = 500;
const OTHER_ACTIONS = ['input', 'change', 'click'] as const;

let last: { button: Element; at: number } | null = null;

const onOtherAction = (event: Event) => {
  if (event.type === 'click' && last?.button.contains(event.target as Node)) return;
  releasePress();
};

/** The next press counts again: the run of the last one is over, or the person did something else. */
export function releasePress(button?: Element | null): void {
  if (button !== undefined && button !== last?.button) return;
  last = null;
  OTHER_ACTIONS.forEach((type) => document.removeEventListener(type, onOtherAction, true));
}

/**
 * True for the second press of a double click (or of a held Enter) on a button that saves. The button is
 * disabled only after React has rendered the running request, so without this two requests leave.
 */
export function isSecondPress(button: Element, at: number): boolean {
  if (last?.button === button && at - last.at < DOUBLE_PRESS_MS) return true;
  last = { button, at };
  OTHER_ACTIONS.forEach((type) => document.addEventListener(type, onOtherAction, true));
  return false;
}
