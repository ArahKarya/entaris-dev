import type { AuthRequest } from '../middleware/auth';
import { can } from './permissionService';

/**
 * Whether a reference route open to every signed-in user may answer with the figures it also holds. An
 * agent (`via` mcp) needs the view right on one of `modules`; a person's own session is not changed.
 */
export async function mayReadFigures(user: AuthRequest['user'], modules: readonly string[]): Promise<boolean> {
  if (user?.via !== 'mcp') return true;
  for (const module of modules) if (await can(user.role, module, 'view')) return true;
  return false;
}
