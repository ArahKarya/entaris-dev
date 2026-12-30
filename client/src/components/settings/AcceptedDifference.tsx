/** What was accepted of a year-close difference (rule 40): amount, where it goes, reason, memo, and until when to settle it. */
import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';
import { showDay } from '@/lib/periodLock';

export interface AcceptedDifferenceData {
  amount: string;
  initialAmount: string | null;
  reason: string | null;
  memoNumber: string | null;
  settleBefore: string | null;
}

interface Props {
  accepted: AcceptedDifferenceData;
  /** The difference as it is now. */
  current: string;
  covered: boolean;
}

export function AcceptedDifference({ accepted, current, covered }: Props) {
  const { t } = useTranslation('yearRepair');
  const state = !covered ? 'over' : Number(current) === Number(accepted.amount) ? 'same' : 'lower';
  const facts = [
    accepted.initialAmount !== null && accepted.initialAmount !== accepted.amount && t('baseline.initial', { amount: formatRupiah(accepted.initialAmount) }),
    accepted.memoNumber && t('baseline.memo', { number: accepted.memoNumber }),
    accepted.reason,
  ].filter(Boolean);
  return (
    <div className="text-xs text-muted-foreground">
      <p className={covered ? undefined : 'text-danger-text'}>
        {t(`baseline.${state}`, { accepted: formatRupiah(accepted.amount), current: formatRupiah(current) })}
      </p>
      {facts.length > 0 && <p className="break-words">{facts.join(' · ')}</p>}
      {accepted.settleBefore && <p className="text-warning-text">{t('baseline.settleBefore', { date: showDay(accepted.settleBefore, '') })}</p>}
    </div>
  );
}
