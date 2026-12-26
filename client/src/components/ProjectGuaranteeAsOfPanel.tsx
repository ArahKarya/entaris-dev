/**
 * Shown while the guarantee list is viewed as of a day: what the figures mean, the balance per account
 * holding it (to compare with the General Ledger) and the guarantees the ledger did not carry yet.
 */
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { exactRupiah, formatDate } from '@/lib/format';
import { accountLabel } from './project-guarantee-utils';
import { Callout } from './purchase-cash/ErrorAlert';

export interface GuaranteeAsOfSummary {
  asOf: string;
  accounts: Array<{ accountId: string | null; accountNumber: string | null; name: string | null; outstanding: number }>;
  notComparedCount: number;
  notComparedOutstanding: number;
}

interface Props {
  asOf: string;
  /** Absent while the figures of this day load. */
  summary?: GuaranteeAsOfSummary;
  onClear: () => void;
}

export function ProjectGuaranteeAsOfPanel({ asOf, summary, onClear }: Props) {
  const { t } = useTranslation('finance');
  return (
    <Callout tone="info">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{t('projectGuarantees.asOf.title', { date: formatDate(asOf) })}</p>
          <p className="mt-0.5 text-xs">{t('projectGuarantees.asOf.description')}</p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={onClear}>{t('projectGuarantees.asOf.clear')}</Button>
      </div>
      {summary && summary.accounts.length > 0 && (
        <dl className="mt-2 space-y-1 text-xs" aria-label={t('projectGuarantees.asOf.accounts')}>
          {summary.accounts.map((a) => (
            <div key={a.accountId ?? 'unknown'} className="flex justify-between gap-4 sm:max-w-md">
              <dt>{a.accountId ? accountLabel(a) : t('projectGuarantees.asOf.unknownAccount')}</dt>
              <dd className="num font-medium">{exactRupiah(a.outstanding)}</dd>
            </div>
          ))}
        </dl>
      )}
      {summary && summary.notComparedCount > 0 && (
        <p className="mt-2 text-xs">
          {t('projectGuarantees.asOf.notCompared', {
            count: summary.notComparedCount, amount: exactRupiah(summary.notComparedOutstanding),
          })}
        </p>
      )}
    </Callout>
  );
}
