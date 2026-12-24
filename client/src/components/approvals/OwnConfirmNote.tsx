/** What a request that only its requester runs (confirmMode `self`) waits for, and until when. */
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
  return <p className={className}>{t(`ownConfirm.${key}`, { name: request.requester.fullName, until: formatDateTime(request.expiresAt) })}</p>;
}
