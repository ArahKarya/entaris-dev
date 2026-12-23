// What only a super-admin may do in person (plan step 13 §2.9, default #19): change an AIRA switch,
// change a super-admin account, upload or restore a backup. The person is read from the tables, not
// from the JWT, which outlives a demotion, and a session with `via` (an agent) never counts.

import type { NextFunction, Response } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import { BusinessError, handleRouteError } from '../utils/errors';

export const USER_SUPER_ADMIN_ONLY = 'USER_SUPER_ADMIN_ONLY';

export interface SessionActor {
  userId: string;
  /** `via` of the session: set for an agent (mcp) and the demo generator, empty for a person. */
  via?: string;
}

/** An active super-admin in their own session. */
export async function isSuperAdminInPerson(actor: SessionActor, db: Pick<Prisma.TransactionClient, 'user' | 'role'> = prisma): Promise<boolean> {
  if (actor.via) return false;
  const user = await db.user.findUnique({ where: { id: actor.userId }, select: { role: true, isActive: true } });
  if (!user?.isActive) return false;
  const role = await db.role.findUnique({ where: { key: user.role }, select: { isSuperAdmin: true, isActive: true } });
  return !!role?.isActive && role.isSuperAdmin;
}

/**
 * Refuses (403) to make, change or (de)activate a super-admin account, or to touch its Telegram link
 * (which can decide approvals), unless a super-admin does it. `role` is the role the account gets.
 */
export async function assertMayChangeAccount(actor: SessionActor, account: { userId?: string; role?: string }): Promise<void> {
  const current = account.userId ? await prisma.user.findUnique({ where: { id: account.userId }, select: { role: true } }) : null;
  const keys = [current?.role, account.role].filter((key): key is string => !!key);
  if ((await prisma.role.count({ where: { key: { in: keys }, isSuperAdmin: true } })) === 0) return;
  if (await isSuperAdminInPerson(actor)) return;
  throw new BusinessError('Hanya super-admin yang dapat membuat atau mengubah akun super-admin.', USER_SUPER_ADMIN_ONLY, 403);
}

/** Route gate for uploading and restoring a backup: the file can hold any account, token or setting. */
export async function requireSuperAdminForRestore(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    if (req.user && (await isSuperAdminInPerson(req.user))) return next();
    throw new BusinessError('Hanya super-admin yang dapat mengunggah atau memulihkan backup.', USER_SUPER_ADMIN_ONLY, 403);
  } catch (error) {
    return handleRouteError(res, error, `${req.method} /backup${req.path}`, 'Gagal memeriksa hak pengguna. Coba lagi.');
  }
}
