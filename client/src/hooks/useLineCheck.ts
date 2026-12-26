/**
 * Lines of a form that are started but not complete. Such a line used to be left out on saving while
 * the message said "saved"; now it stops the save and says what is missing. Only a blank line is skipped.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

export interface LineRule<T, K extends string> {
  /** Nothing the user would miss was entered. */
  isBlank: (line: T, index: number) => boolean;
  /** What a line that is not blank still needs. */
  missing: (line: T, index: number) => readonly (K | false)[];
  /** Name of each field as the form shows it. */
  labels: Readonly<Record<K, string>>;
  /** Which list the line is in, for a form with more than one. */
  section?: string;
}

export interface LineCheck<T, K extends string> {
  /** The lines to save. */
  filled: T[];
  /** Call before saving: true when a line is incomplete, which is then marked. */
  refuses: () => boolean;
  /** One sentence per incomplete line, once a save was refused; they go away as the lines are completed. */
  messages: string[];
  isMissing: (index: number, field: K) => boolean;
  /** Text for a field's `error`. */
  errorOf: (index: number, field: K) => string | undefined;
}

export function useLineCheck<T, K extends string>(lines: readonly T[], { isBlank, missing, labels, section }: LineRule<T, K>): LineCheck<T, K> {
  const { t } = useTranslation('common');
  const [marked, setMarked] = useState(false);
  const problems = new Map<number, K[]>();
  lines.forEach((line, index) => {
    if (isBlank(line, index)) return;
    const fields = missing(line, index).filter((field): field is K => field !== false);
    if (fields.length > 0) problems.set(index, fields);
  });
  // Completed: a line added after this is marked only by the next save.
  if (marked && problems.size === 0) setMarked(false);

  const isMissing = (index: number, field: K) => marked && !!problems.get(index)?.includes(field);
  return {
    filled: lines.filter((line, index) => !isBlank(line, index)),
    refuses: () => {
      setMarked(problems.size > 0);
      return problems.size > 0;
    },
    messages: marked
      ? [...problems].map(([index, fields]) => {
        const row = { n: index + 1, fields: fields.map((field) => labels[field]).join(', ') };
        return section ? t('lineCheck.rowIn', { ...row, section }) : t('lineCheck.row', row);
      })
      : [],
    isMissing,
    errorOf: (index, field) => (isMissing(index, field) ? t('lineCheck.required') : undefined),
  };
}
