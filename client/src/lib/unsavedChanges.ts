/**
 * One guard for typed input that is not saved yet (audit 25). A form dialog, a page or a settings panel
 * registers while it is open; leaving it asks first. Without UnsavedChangesGate on the screen nothing
 * asks and leaving works as usual.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';

export interface UnsavedSource {
  isDirty: () => boolean;
  /** The part lives in the query string (?tab=, ?draft=): another query leaves it too. */
  inQuery?: boolean | (() => boolean);
}

const sources = new Set<UnsavedSource>();
const listeners = new Set<() => void>();
let hosts = 0;
let discarding = false;
let question: { discard: () => void } | null = null;

const setQuestion = (next: typeof question) => {
  question = next;
  listeners.forEach((notify) => notify());
};

export function registerUnsaved(source: UnsavedSource): () => void {
  sources.add(source);
  return () => void sources.delete(source);
}

/** Whether something would be lost; `samePath` = only the query changes. */
export function hasUnsavedChanges(samePath = false): boolean {
  // The person agreed already; closing the form may also change the address.
  if (discarding) return false;
  return [...sources].some((s) => (!samePath || (typeof s.inQuery === 'function' ? s.inQuery() : s.inQuery)) && s.isDirty());
}

/** Asks "Buang perubahan?" and runs `discard` when the person says so. */
export function askToDiscard(discard: () => void): void {
  if (hosts === 0) {
    discard();
    return;
  }
  const agreed = () => {
    discarding = true;
    try {
      discard();
    } finally {
      discarding = false;
    }
  };
  setQuestion({ discard: agreed });
}

/** For a choice inside a page that empties what was typed, such as another role or another warehouse. */
export function discardChangesThen(dirty: boolean, next: () => void): void {
  if (dirty) askToDiscard(next);
  else next();
}

/** The open question, for UnsavedChangesGate. */
export function useDiscardQuestion() {
  const current = useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    () => question,
  );
  useEffect(() => {
    hosts += 1;
    return () => {
      hosts -= 1;
      setQuestion(null);
    };
  }, []);
  return { question: current, close: () => setQuestion(null) };
}

/** Guards a page or panel while `dirty`. */
export function useUnsavedChanges(dirty: boolean, { inQuery = false }: { inQuery?: boolean } = {}): void {
  const now = useRef(dirty);
  useEffect(() => {
    now.current = dirty;
  }, [dirty]);
  useEffect(() => registerUnsaved({ isDirty: () => now.current, inQuery }), [inQuery]);
}
