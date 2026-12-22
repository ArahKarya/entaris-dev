/**
 * "Map as Kas & Bank" on a new account (E2-R19). Cash and bank accounts are the accounts mapped to
 * the CASH role, by id; a new bank account under a group whose sub-accounts are cash would otherwise
 * be refused by payments, payment requests, the cash book, reconciliation, guarantees and deposit
 * refunds until someone maps it. POST /coa with mapAsCash adds the mapping on the server, in the
 * transaction that creates the account (Admin), so no CASH list read earlier is ever sent back.
 */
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
