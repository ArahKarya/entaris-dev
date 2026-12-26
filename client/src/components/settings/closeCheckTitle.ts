import type { TFunction } from 'i18next';

/** Label of a check; one registered later by another module falls back to its id. */
export function checkTitle(t: TFunction<'settings'>, id: string): string {
  return t(`fiscal.checklist.checks.${id}.title`, { defaultValue: id });
}
