import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Account number mapped to a system account role (Pengaturan > Akun Sistem), as the services
 * resolve it. Integration tests use this instead of hardcoding numbers such as 2.1.5, because
 * the chart of accounts (and so the mapping) differs between installations.
 */
export async function systemAccountNumber(prisma: PrismaClient, role: string): Promise<string> {
  const mapping = await prisma.systemAccountMapping.findFirst({
    where: { role },
    orderBy: { sortOrder: 'asc' },
    include: { account: { select: { accountNumber: true } } },
  });
  if (!mapping) throw new Error(`No system account mapped for role ${role}.`);
  return mapping.account.accountNumber;
}

/**
 * Id of the first active detail account mapped to CASH. Payments match their cash account by id
 * against the CASH role, not by number prefix (PR-8.P1): an unordered 1.1.x pick can land on a leaf
 * the database does not map to CASH, or on an inactive one.
 */
export async function mappedCashAccountId(db: Pick<Prisma.TransactionClient, 'systemAccountMapping'>): Promise<string> {
  const mapping = await db.systemAccountMapping.findFirst({
    where: { role: 'CASH', account: { isGroup: false, isActive: true } },
    orderBy: { sortOrder: 'asc' },
    select: { accountId: true },
  });
  if (!mapping) throw new Error('No active detail account mapped to CASH.');
  return mapping.accountId;
}
