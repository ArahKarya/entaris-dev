import { useTranslation } from 'react-i18next';
import { focusRing } from '@/components/ui/styles';
import { can } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import type { LedgerEntry } from './LedgerAccountCard';

/** The journal number of a ledger line; it opens the journal for whoever may read journals. */
export function JournalNumberButton({ entry, onOpen }: { entry: LedgerEntry; onOpen: (journalId: string) => void }) {
  const { t } = useTranslation('reports');
  const { entryNumber, referenceId } = entry;
  if (!entryNumber) return <span className="text-muted-foreground">—</span>;
  if (!referenceId || !can('journal', 'view')) return <span className="whitespace-nowrap font-mono text-xs">{entryNumber}</span>;
  return (
    <button
      type="button"
      onClick={() => onOpen(referenceId)}
      aria-label={t('ledgerAccountCard.openJournal', { number: entryNumber })}
      className={cn('min-h-8 whitespace-nowrap rounded-sm font-mono text-xs font-medium text-primary hover:underline max-sm:min-h-11', focusRing)}
    >
      {entryNumber}
    </button>
  );
}
