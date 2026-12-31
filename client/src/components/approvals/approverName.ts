/**
 * Who decides a request that was just queued, for the requester's toast (screen check M4): the role its approval
 * rule named when it was made (requiredRole), else whoever may decide approvals. Never "manajer". The texts live in
 * the common namespace: the toast shows on pages that never loaded the approvals one.
 */
import i18n from '@/i18n';

export const approverName = (response: unknown): string => {
  const request = (response as { request?: { requiredRole?: unknown } } | null | undefined)?.request;
  const role = typeof request?.requiredRole === 'string' && request.requiredRole.trim() ? request.requiredRole.trim() : null;
  return role ? i18n.t('common:approver.role', { role }) : i18n.t('common:approver.any');
};
