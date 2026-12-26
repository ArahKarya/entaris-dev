import { useCallback, useState } from 'react';
import type { UnreadableNumber } from '@/components/ui/number-input';

export type UnreadableRows = Readonly<Record<string, UnreadableNumber>>;

/**
 * The number fields of a list whose text cannot be read, by row. A list that takes rows off the screen (search,
 * filter, reload) keeps this in the form: the form itself has only '' or the old number, and the save stop of the
 * field goes away with the field.
 */
export function useUnreadableRows() {
  const [unreadable, setUnreadable] = useState<UnreadableRows>({});
  /** For `onUnreadable` of the field. */
  const report = useCallback((rowId: string, number: UnreadableNumber | null) => {
    setUnreadable((prev) => {
      if (number) return { ...prev, [rowId]: number };
      if (!(rowId in prev)) return prev;
      const { [rowId]: _readable, ...rest } = prev;
      return rest;
    });
  }, []);
  const clear = useCallback(() => setUnreadable({}), []);
  return { unreadable, report, clear };
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Rows a filter must not hide: those with unreadable text. A row stays until the filter changes again, so it does not
 * leave while its number is being corrected.
 */
export function useHeldRows(unreadable: UnreadableRows, filter: string): ReadonlySet<string> {
  const [held, setHeld] = useState({ filter, ids: NONE });
  const kept = held.filter === filter ? held.ids : NONE;
  const added = Object.keys(unreadable).filter((id) => !kept.has(id));
  if (held.filter === filter && added.length === 0) return held.ids;
  const ids = new Set([...kept, ...added]);
  setHeld({ filter, ids });
  return ids;
}
