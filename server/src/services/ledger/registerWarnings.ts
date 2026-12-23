// Warnings for a hand-made journal on a fixed asset or accumulated depreciation account (plan step 10
// §2.9): a journal.control holder may post it, but the asset register does not follow by itself.

import type { Prisma } from '@prisma/client';
import { loadControlAccountMap } from './accountGuard';
import { ASSET_REGISTER_ROLES, ENFORCED_REGISTER_ROLES } from './registerRoles';

type Tx = Prisma.TransactionClient;

/** One warning per asset register account among `accountIds`, by account number; [] when there is none. */
export async function assetRegisterWarnings(tx: Tx, accountIds: Iterable<string>): Promise<string[]> {
  const roles = ASSET_REGISTER_ROLES.filter((role) => ENFORCED_REGISTER_ROLES.includes(role));
  const ids = [...new Set(accountIds)];
  if (roles.length === 0 || ids.length === 0) return [];
  const kinds = await loadControlAccountMap(tx, roles);
  const registerIds = ids.filter((id) => roles.some((role) => kinds.get(id)?.includes(role)));
  if (registerIds.length === 0) return [];
  const accounts = await tx.account.findMany({
    where: { id: { in: registerIds } },
    select: { accountNumber: true, name: true },
    orderBy: { accountNumber: 'asc' },
  });
  return accounts.map((a) => `Akun ${a.accountNumber} ${a.name} harus sama dengan register Aset Tetap: tautkan jurnal ini ke asetnya, kalau tidak menjadi selisih register.`);
}
