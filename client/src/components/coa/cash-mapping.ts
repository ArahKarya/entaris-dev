/**
 * "Map as Kas & Bank" on a new account (E2-R19). Cash and bank accounts are the accounts mapped to
 * the CASH role, by id; a new bank account under a group whose sub-accounts are cash would otherwise
 * be refused by payments, payment requests, the cash book, reconciliation, guarantees and deposit
 * refunds until someone maps it. The mapping goes through the existing PUT /system-accounts (Admin).
 */
import api from '@/lib/api';
import { getStoredUser } from '@/lib/permissions';

interface ParentGroup {
  children: ReadonlyArray<{ id: string }>;
}

/** Whether the form offers the option: a new detail account under a group with a CASH child, for an Admin. */
export function offersCashMapping(
  parent: ParentGroup | null,
  isGroup: boolean,
  cashAccountIds: readonly string[],
  role: string | undefined = getStoredUser()?.role,
): boolean {
  if (!parent || isGroup || role !== 'Admin') return false;
  const cash = new Set(cashAccountIds);
  return parent.children.some((c) => cash.has(c.id));
}

/** The CASH mappings after adding `accountId` last; the accounts mapped already keep their order. */
export function cashMappingsWith(cashAccountIds: readonly string[], accountId: string) {
  return [...cashAccountIds.filter((id) => id !== accountId), accountId].map((id, sortOrder) => ({ role: 'CASH', accountId: id, sortOrder }));
}

/** Maps `accountId` to CASH next to the accounts mapped already. */
export async function mapAccountAsCash(cashAccountIds: readonly string[], accountId: string): Promise<void> {
  await api.put('/system-accounts', { mappings: cashMappingsWith(cashAccountIds, accountId) });
}
