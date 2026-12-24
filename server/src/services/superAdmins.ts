import { prisma } from '../lib/prisma';

/** Active people with an active super-admin role: who is told what agents do. */
export async function activeSuperAdminIds(): Promise<string[]> {
  const roles = await prisma.role.findMany({ where: { isSuperAdmin: true, isActive: true }, select: { key: true } });
  const users = await prisma.user.findMany({ where: { isActive: true, role: { in: roles.map((r) => r.key) } }, select: { id: true } });
  return users.map((u) => u.id);
}
