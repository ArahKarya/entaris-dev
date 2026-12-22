import type { Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

export const ASSET_DISPOSAL_ACCOUNT_NUMBER = '8.6';
export const ASSET_DISPOSAL_ACCOUNT_NAME = 'Laba/Rugi Disposisi Aset';

/**
 * Maps ASSET_DISPOSAL_GAIN_LOSS to 8.6, under the same conditions as
 * prisma/migrations/20261204610000_asset_disposal_role: only while the role has no mapping and 8.6 is
 * the seeded account (active expense detail account with that name). Returns whether it was mapped.
 */
export async function seedAssetDisposalMapping(db: Db): Promise<boolean> {
  const role = 'ASSET_DISPOSAL_GAIN_LOSS';
  if ((await db.systemAccountMapping.count({ where: { role } })) > 0) return false;
  const account = await db.account.findFirst({
    where: {
      accountNumber: ASSET_DISPOSAL_ACCOUNT_NUMBER,
      name: ASSET_DISPOSAL_ACCOUNT_NAME,
      rootType: 'EXPENSE',
      isGroup: false,
      isActive: true,
    },
    select: { id: true },
  });
  if (!account) return false;
  await db.systemAccountMapping.create({ data: { role, accountId: account.id, sortOrder: 0 } });
  return true;
}
