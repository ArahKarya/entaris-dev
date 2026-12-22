import { toast } from 'sonner';

/**
 * Shows what a posted journal still needs, e.g. linking a journal on a fixed asset register account to
 * its asset (`warnings` of POST /journals and of the journal import). The text is the toast id, so
 * several journals of one form with the same warning show it once.
 */
export function toastJournalWarnings(data: { warnings?: string[] } | undefined): void {
  for (const w of data?.warnings ?? []) toast.warning(w, { id: w });
}
