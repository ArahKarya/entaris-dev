/** Sales owner (PIC) validation and the user list behind the PIC picker. */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { BusinessError } from '../../utils/errors';
import { PEOPLE_ONLY } from '../serviceAccount';

type Db = Prisma.TransactionClient | typeof prisma;

/** Throws when the id is not an active person. */
export async function assertSalesOwner(db: Db, userId: string): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { isActive: true, isServiceAccount: true } });
  if (!user || !user.isActive || user.isServiceAccount) throw new BusinessError('PIC sales harus pengguna aktif.');
}

export interface SalesUserOption {
  id: string;
  fullName: string;
}

/** Active users for the PIC picker (id and name only; open to anyone with CRM view). */
export async function listSalesUsers(db: Db = prisma): Promise<SalesUserOption[]> {
  return db.user.findMany({
    where: { ...PEOPLE_ONLY, isActive: true },
    select: { id: true, fullName: true },
    orderBy: { fullName: 'asc' },
  });
}
