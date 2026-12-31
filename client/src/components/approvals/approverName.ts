/**
 * Who decides a request that was just queued, for the requester's toast (screen check M4): the role its approval
 * rule named when it was made (requiredRole), else whoever may decide approvals. Never "manajer".
 */
import i18n from '@/i18n';

export const approverName = (response: unknown): string => {
  const request = (response as { request?: { requiredRole?: unknown } } | null | undefined)?.request;
  const role = typeof request?.requiredRole === 'string' && request.requiredRole.trim() ? request.requiredRole.trim() : null;
  return role ? i18n.t('approvals:approver.role', { role }) : i18n.t('approvals:approver.any');
};
