import { invalidatePermissionCache } from '../../services/permissionService';
import type { Tx } from './routeHarness';

/**
 * The built-in super admin role, which the boot seed makes and the CI database lacks: without it the default
 * actor 'Admin' of callRoute has no capability, so a count or a run of theirs would wait for approval.
 */
export async function ensureAdminRole(tx: Tx): Promise<void> {
  await tx.role.upsert({ where: { key: 'Admin' }, create: { key: 'Admin', name: 'Admin', isSystem: true, isSuperAdmin: true }, update: {} });
  invalidatePermissionCache();
}
