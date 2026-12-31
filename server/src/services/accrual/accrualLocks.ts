// The accounts of accrual pairs, for whoever locks the accounts of all its journals before the first one.
import type { Prisma } from '@prisma/client';
import { ACCRUAL_ROLE } from './accrualIdentity';
import { accrualScope, dayIsOpen, endedMonths, monthEnd } from './accrualMonths';

type Tx = Prisma.TransactionClient;

/** The accounts of new pairs and those the given journals of pairs already used. */
export async function accrualAccountIds(tx: Tx, accrualJournalIds: readonly string[]): Promise<string[]> {
  const mapped = await tx.systemAccountMapping.findMany({ where: { role: { in: [ACCRUAL_ROLE, 'SALES', 'TAX_OUTPUT'] } }, select: { accountId: true } });
  const posted = accrualJournalIds.length === 0 ? [] : await tx.journalItem.findMany({
    where: { journalEntryId: { in: [...accrualJournalIds] } }, select: { accountId: true }, distinct: ['accountId'],
  });
  return [...new Set([...mapped, ...posted].map((r) => r.accountId))];
}

/**
 * The accounts refreshDeliveryAccrualInTx may post to for the notes after a change dated `fromDay` (left out:
 * any day). Add them to the caller's one lockPostingAccounts. Empty while no month that is over can be posted,
 * so an ordinary note does not wait for the revenue account.
 */
export async function accrualLockIds(tx: Tx, noteIds: readonly string[], fromDay?: string): Promise<string[]> {
  const scope = await accrualScope(tx);
  if (!scope) return [];
  const months = endedMonths(scope, fromDay ?? `${scope.firstMonth}-01`);
  let open = false;
  for (const month of months) open = open || (await dayIsOpen(tx, monthEnd(month), true));
  if (!open) return [];
  const pairs = await tx.deliveryAccrual.findMany({ where: { deliveryOrderId: { in: [...noteIds] }, status: 'Active' }, select: { accrualJournalId: true } });
  return accrualAccountIds(tx, pairs.map((p) => p.accrualJournalId));
}
