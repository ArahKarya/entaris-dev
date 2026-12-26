import { useState } from 'react';

interface Keys {
  next: number;
  keys: readonly number[];
}

function resized({ next, keys }: Keys, count: number): Keys {
  if (keys.length >= count) return { next, keys: keys.slice(0, count) };
  const added = Array.from({ length: count - keys.length }, (_, i) => next + i);
  return { next: next + added.length, keys: [...keys, ...added] };
}

/**
 * React keys for rows without an id. With the index as key, removing a row moves the values below it to other
 * fields, and a number that cannot be read is lost: its text lives in the field, the row has only ''.
 * Call `splice` together with the same change of the rows; rows added at the end need nothing.
 */
export function useRowKeys(count: number) {
  const [stored, setStored] = useState<Keys>(() => resized({ next: 0, keys: [] }, count));
  const current = stored.keys.length === count ? stored : resized(stored, count);
  if (current !== stored) setStored(current);

  const splice = (start: number, removed: number, added = 0) =>
    setStored(({ next, keys }) => ({
      next: next + added,
      keys: [...keys.slice(0, start), ...Array.from({ length: added }, (_, i) => next + i), ...keys.slice(start + removed)],
    }));
  return { keyOf: (index: number): number => current.keys[index], splice };
}
