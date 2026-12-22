// Trial balance (E2-R17, G-45, G-69): opening, period movement and closing per account, read from
// the active ledger rows through the one ledger query module (accountTrial). Totals are computed
// here over every row, so a client-side search never changes them.
import type { Prisma } from '@prisma/client';
import { accountTrial, type DayRange } from '../ledger/ledgerQueries';
import { buildTrialBalanceReport, type TrialBalanceReport } from '../../utils/trialBalance';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account'>;

/**
 * The trial balance over inclusive business days. A missing start means "from the first row"
 * (opening 0), a missing end is unbounded. Group and inactive accounts with postings are listed,
 * flagged isGroup / isActive.
 */
export async function computeTrialBalance(db: Db, range: DayRange): Promise<TrialBalanceReport> {
  const [trial, accounts] = await Promise.all([
    accountTrial(db, range),
    db.account.findMany({
      select: { id: true, name: true, accountNumber: true, accountType: true, rootType: true, isGroup: true, isActive: true },
    }),
  ]);
  const sums = [...trial].map(([accountId, t]) => ({
    accountId,
    debit: t.debit.toString(),
    credit: t.credit.toString(),
    openingDebit: t.opening.debit.toString(),
    openingCredit: t.opening.credit.toString(),
  }));
  return buildTrialBalanceReport(
    accounts.filter((a) => trial.has(a.id)).map((a) => ({ ...a, accountType: a.accountType as string, rootType: a.rootType as string })),
    sums,
  );
}
