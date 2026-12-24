// The accounts whose ledger rows stand for real money, for the rule that no repair moves them without a
// decision per row (plan step 11 §1 rule 6, question #4). Wider than the CASH role on purpose: CASH takes
// several accounts, and one dropped from it leaves no role move behind, so a closed bank would pass for an
// ordinary account. Only a guard; reports and postings keep to the role (systemAccounts.getCashAccountIds).

import type { Prisma } from '@prisma/client';
import { REGISTER_ACCOUNT_ROLES, loadControlAccountMap } from '../ledger/accountGuard';

/**
 * Accounts that hold the CASH role or a recorded move from it, and asset accounts that were reconciled with a
 * bank statement or named as the cash side of a payment, cash book or payment request. A payment that is a
 * credit or an opening names its deposit or equity account there: an account of another role is not cash.
 */
export async function loadMoneyAccountIds(tx: Prisma.TransactionClient): Promise<ReadonlySet<string>> {
  const kinds = await loadControlAccountMap(tx, ['CASH', 'OPENING_EQUITY', ...REGISTER_ACCOUNT_ROLES]);
  const used = await tx.$queryRaw<{ id: string; reconciled: boolean }[]>`
    SELECT u.id, bool_or(u.reconciled) AS reconciled
      FROM (SELECT account_id AS id, true AS reconciled FROM bank_reconciliations
            UNION SELECT account_id, false FROM payments
            UNION SELECT cash_account_id, false FROM cash_book_drafts
            UNION SELECT cash_account_id, false FROM payment_requests
            UNION SELECT settlement_cash_account_id, false FROM payment_requests) u
      JOIN accounts a ON a.id = u.id AND a."rootType" = 'ASSET'
     GROUP BY u.id`;
  return new Set([
    ...[...kinds].filter(([, held]) => held.includes('CASH')).map(([id]) => id),
    ...used.filter((u) => u.reconciled || !kinds.has(u.id)).map((u) => u.id),
  ]);
}
