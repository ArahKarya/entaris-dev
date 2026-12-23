import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { BookOpen } from 'lucide-react';
import { formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { LinkedJournal } from './journals';

interface JournalListProps {
  journals: readonly LinkedJournal[];
  /** Link to the General Ledger (needs the journal view permission). */
  canView: boolean;
  showKind?: boolean;
  className?: string;
}

/** Journal numbers with their dates; a journal moved to the open period also shows its own day. */
export function JournalList({ journals, canView, showKind = false, className }: JournalListProps) {
  const { t } = useTranslation('finance');
  return (
    <ul className={cn('space-y-1.5 text-sm', className)}>
      {journals.map((j) => (
        <li key={j.entryNumber}>
          {canView ? (
            <Link to={`/gl?q=${encodeURIComponent(j.entryNumber)}`} className="inline-flex items-center gap-1 text-primary hover:underline">
              <BookOpen className="size-3.5" aria-hidden />
              {j.entryNumber}
            </Link>
          ) : (
            j.entryNumber
          )}
          <span className="block text-xs text-muted-foreground">
            {[
              showKind && t(`paymentRequestJournals.kind.${j.kind}`),
              j.date && formatDate(j.date),
              j.movedFrom && t('paymentRequestJournals.movedFrom', { date: formatDate(j.movedFrom) }),
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </li>
      ))}
    </ul>
  );
}
