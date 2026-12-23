import { useTranslation } from 'react-i18next';
import { formatDate } from '@/lib/format';
import { Badge } from '@/components/ui/badge';
import { JournalPreview } from '@/components/fixed-assets/JournalPreview';
import { formatMoney, type SettlementPreviewJournal } from './payment-request';

/** The journals a settlement will post, one per expense month, each with its own date. */
export function SettlementJournalsPreview({ journals }: { journals: readonly SettlementPreviewJournal[] }) {
  const { t } = useTranslation('finance');
  return (
    <ol className="space-y-2" aria-label={t('settlementPostDialog.journals.label')}>
      {journals.map((j, i) => (
        <li key={`${j.originDay}-${i}`}>
          <JournalPreview
            title={
              <span className="flex flex-wrap items-center gap-2">
                {t(j.day ? 'settlementPostDialog.journals.title' : 'settlementPostDialog.journals.blocked', {
                  n: i + 1,
                  total: journals.length,
                  date: formatDate(j.day ?? j.originDay),
                })}
                {j.moved && <Badge variant="warning">{t('settlementPostDialog.journals.moved')}</Badge>}
              </span>
            }
            lines={j.lines.map((l) => ({
              side: l.side,
              account: l.accountLabel ?? <span className="text-warning-text">{t('settlementPostDialog.accountMissing')}</span>,
              amount: formatMoney(l.amount),
            }))}
            note={j.moved ? t('settlementPostDialog.journals.movedFrom', { date: formatDate(j.originDay) }) : undefined}
          />
        </li>
      ))}
    </ol>
  );
}
