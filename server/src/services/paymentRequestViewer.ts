// Who is looking at a payment request, for paymentRequestRules (canViewRequest, scopeWhere, ...).

import { PR_MODULE, type ViewerCtx } from './paymentRequestRules';
import { can, isSuperAdminRole } from './permissionService';

export async function paymentRequestViewer({ userId, role }: { userId: string; role: string }): Promise<ViewerCtx> {
  const [isSuperAdmin, isFinance, canViewAll] = await Promise.all([
    isSuperAdminRole(role),
    can(role, PR_MODULE, 'edit'),
    can(role, PR_MODULE, 'view'),
  ]);
  return { id: userId, role, isSuperAdmin, isFinance, canViewAll };
}
