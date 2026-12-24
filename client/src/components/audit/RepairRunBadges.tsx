/** Result of a repair run and whether it was taken back. */
import { useTranslation } from 'react-i18next';
import { StatusBadge } from '@/components/shared';
import { RUN_STATUS_TONE, type RepairRun } from './repairRuns';

export default function RepairRunBadges({ run: { status, undo } }: { run: RepairRun }) {
  const { t } = useTranslation('shell');
  return (
    <>
      <StatusBadge label={t(`auditTrail.repairs.status.${status}`)} tone={RUN_STATUS_TONE[status]} />
      {undo && (undo.left.length > 0
        ? <StatusBadge label={t('auditTrail.repairs.partlyUndone')} tone="warning" />
        : <StatusBadge label={t('auditTrail.repairs.undone')} tone="neutral" />)}
    </>
  );
}
