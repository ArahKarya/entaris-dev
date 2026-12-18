// One Idempotency-Key per opening of a posting form (PR-8.C4, lib/idempotency.ts).
import { useCallback, useState } from 'react';
import { newIdempotencyKey } from '@/lib/idempotency';

export interface IdempotencyKeyState {
  /** The key of this opening: the same for every retry until the form closes or renew() runs. */
  key: string;
  /** A fresh key, for a form that stays open and starts a new document after a success. */
  renew: () => void;
}

/** The form's open flag, or the id of the document it is open on (falsy = closed). */
export type FormSession = boolean | string | number | null | undefined;

/**
 * The form's key. `session` is the form's open flag, or the id of the document a dialog is open
 * on, for a dialog that can switch documents without closing; a component that mounts only while
 * open can leave it out. The key changes when the form opens again or moves to another document,
 * never while it stays on one, so a retry after a timeout or a lost response replays the first
 * posting instead of making a second one.
 */
export function useIdempotencyKey(session: FormSession = true): IdempotencyKeyState {
  const [state, setState] = useState(() => ({ session, key: newIdempotencyKey() }));
  let current = state;
  if (!Object.is(state.session, session)) {
    // Derived during render (React's "previous props" pattern), so the first render of a reopened
    // form already holds the new key and no request can leave with the old one.
    current = { session, key: session ? newIdempotencyKey() : state.key };
    setState(current);
  }
  const renew = useCallback(() => setState((s) => ({ ...s, key: newIdempotencyKey() })), []);
  return { key: current.key, renew };
}
