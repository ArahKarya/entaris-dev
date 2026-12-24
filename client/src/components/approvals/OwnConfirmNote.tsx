/** What a request that only its requester runs (confirmMode `self`) waits for, until when, and whether an identical one exists. */
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/format';
import type { ApprovalRequest } from '../ApprovalPanel';
import type { DecisionAccess } from './decision-access';

export function OwnConfirmNote({ request, access, className }: { request: ApprovalRequest; access: DecisionAccess | null; className?: string }) {
  const { t } = useTranslation('approvals');
  if (access?.kind !== 'run' && access?.kind !== 'runByOther') return null;
  // One that ran before may have been recorded, whatever its status says.
  const own = !access.expired ? 'waiting' : request.payload?.lastErrorAt ? 'expiredAfterTry' : 'expired';
  const key = access.kind === 'run' ? own : access.expired ? 'byOtherExpired' : 'byOther';
  const same = own === 'waiting' && access.kind === 'run' ? request.sameRequest : undefined;
  const sameKey = same?.status === 'Approved' ? 'sameRan' : same?.status === 'Pending' ? 'sameWaiting' : 'sameUnsure';
  return (
    <div className={className}>
      <p>{t(`ownConfirm.${key}`, { name: request.requester.fullName, until: formatDateTime(request.expiresAt) })}</p>
      {same && (
        <p className="mt-1.5 rounded-md border border-warning/30 bg-warning-subtle px-2.5 py-1.5 text-warning-text">
          {t(`ownConfirm.${sameKey}`, { at: formatDateTime(same.at), number: same.documentNumber ? ` (${same.documentNumber})` : '' })}
        </p>
      )}
    </div>
  );
}
