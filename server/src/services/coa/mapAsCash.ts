/**
 * "Map as Kas & Bank" when an account is created (E2-R19): the new account joins the CASH role next
 * to the accounts mapped already, in the transaction that creates it. Additive on purpose: the client
 * never sends the whole CASH list, so a CASH mapping someone saved meanwhile (Settings > System
 * Accounts, another Admin) cannot be dropped by a list read before it.
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { postableAccountProblem, type AccountLite } from '../ledger/accountGuard';
import { SYSTEM_ACCOUNT_ROLES } from '../../types/systemAccounts';

/** Adds `account` last to the CASH role. The caller holds lockRemaps, as PUT /system-accounts does. */
export async function mapNewAccountAsCash(tx: Prisma.TransactionClient, account: AccountLite): Promise<void> {
  const meta = SYSTEM_ACCOUNT_ROLES.CASH;
  const problem = postableAccountProblem(
    account,
    { label: `Peran ${meta.label}`, rootTypes: [meta.expectedRootType], allowControl: true },
    null,
  );
  if (problem) throw new BusinessError(problem.message, problem.code);
  const last = await tx.systemAccountMapping.aggregate({ where: { role: 'CASH' }, _max: { sortOrder: true } });
  await tx.systemAccountMapping.create({
    data: { role: 'CASH', accountId: account.id, sortOrder: (last._max.sortOrder ?? -1) + 1 },
  });
}
