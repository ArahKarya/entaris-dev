import { can, isSuperAdminRole } from './permissionService';
import { PR_MODULE, type ViewerCtx } from './paymentRequestRules';

/** What decides which payment requests a user sees (scopeWhere, canViewRequest), from their role. */
export async function loadViewerCtx({ userId, role }: { userId: string; role: string }): Promise<ViewerCtx> {
  const [isSuperAdmin, isFinance, canViewAll] = await Promise.all([
    isSuperAdminRole(role),
    can(role, PR_MODULE, 'edit'),
    can(role, PR_MODULE, 'view'),
  ]);
  return { id: userId, role, isSuperAdmin, isFinance, canViewAll };
}
