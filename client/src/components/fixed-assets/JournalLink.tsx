import { Link } from 'react-router-dom';
import { BookOpen } from 'lucide-react';
import { formatDate } from '@/lib/format';
import { can } from '@/lib/permissions';
import type { JournalRef } from './types';

/** Number and date of an asset's journal; opens it in the ledger for a user who may see journals. */
export function JournalLink({ journal }: { journal: JournalRef }) {
  return (
    <>
      {can('journal', 'view') ? (
        <Link to={`/gl?q=${encodeURIComponent(journal.entryNumber)}`} className="inline-flex items-center gap-1 text-primary hover:underline">
          <BookOpen className="size-3.5" aria-hidden />
          {journal.entryNumber}
        </Link>
      ) : (
        journal.entryNumber
      )}{' '}
      · {formatDate(journal.date)}
    </>
  );
}
