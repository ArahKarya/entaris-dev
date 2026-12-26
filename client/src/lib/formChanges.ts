/**
 * Tells whether the person changed something in an open form, by comparing its fields with what they were
 * before the first change. Only a change made by the person counts: a default, a document number or a rate
 * that arrives later does not, and a field put back to its old value is no change.
 */

/** Fields that do not belong to what would be saved, such as a search box or a filter. */
const IGNORED = '[type="search"], [role="searchbox"], [role="search"] *, [data-no-guard], [data-no-guard] *';
const FIELDS = 'input:not([type="hidden"]):not([type="file"]), textarea, select, [role="combobox"], [role="checkbox"], [role="switch"], [role="radio"], [aria-pressed], [contenteditable="true"]';

function valueOf(el: Element): string {
  if (el instanceof HTMLInputElement) return el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : el.value;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el.value;
  return el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed') ?? el.textContent ?? '';
}

function read(root: HTMLElement): string {
  return [...root.querySelectorAll(FIELDS)].filter((el) => !el.matches(IGNORED)).map(valueOf).join('\u0000');
}

const withFiles = (event: Event): boolean => {
  const target = event.target as Element | null;
  if (!target || target.closest('[data-no-guard]')) return false;
  if (event.type === 'drop') return ((event as DragEvent).dataTransfer?.files.length ?? 0) > 0;
  return target instanceof HTMLInputElement && target.type === 'file';
};

export interface FormWatch {
  /** Every focus, pointer, key, click, input, change and drop event of the form, before the form handles it. */
  onEvent: (root: HTMLElement | null, event: Event) => void;
  isDirty: (root: HTMLElement | null) => boolean;
  reset: () => void;
}

export function createFormWatch(): FormWatch {
  let before: string | null = null;
  let changed = false;
  let files = false;
  let check: ReturnType<typeof setTimeout> | undefined;

  const settle = (root: HTMLElement | null) => {
    clearTimeout(check);
    check = undefined;
    if (root && before !== null && read(root) !== before) changed = true;
  };

  return {
    onEvent(root, event) {
      if (!root) return;
      if ((event.type === 'change' || event.type === 'drop') && root.contains(event.target as Node) && withFiles(event)) files = true;
      if (changed) return;
      // The text is already in the field here, so `before` stays what the earlier focus or key saw.
      if (event.type === 'input' || event.type === 'change') {
        if (check === undefined) check = setTimeout(() => settle(root));
        return;
      }
      if (check !== undefined) settle(root);
      if (changed) return;
      before = read(root);
      check = setTimeout(() => settle(root));
    },
    isDirty(root) {
      if (files) return true;
      if (!root || before === null) return false;
      if (check !== undefined) settle(root);
      return changed && read(root) !== before;
    },
    reset() {
      clearTimeout(check);
      check = undefined;
      before = null;
      changed = false;
      files = false;
    },
  };
}
