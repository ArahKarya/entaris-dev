// The fixed asset register against the ledger, and depreciation journals no schedule row points at (plan
// step 10 §2.8, PR-10.A9; E8-R1, E8-R4). The health check passes today, the year-end check (10.X1) the
// last day of the year being closed, step 11 repairs what these find. Detection only.
import { Prisma, type PrismaClient } from '@prisma/client';
import { computeImpactDecimal } from '../../utils/accountBalance';
import { businessDayOf } from '../../utils/businessDate';
import { accountBalancesAsOf, type Day } from '../ledger/ledgerQueries';
import { ASSET_REGISTER_ROLES } from '../ledger/registerRoles';
import { assetRegisterAsOf, type AcquisitionSource, type LegacyDisposedRow } from './assetRegisterAsOf';

type Db = Prisma.TransactionClient | PrismaClient;
type Decimal = Prisma.Decimal;

/**
 * Why an account differs, as a code the client translates (auth:healthCheck.note.<code>):
 *   legacyDisposed  assets disposed of before disposals were posted: they left the register, their cost
 *                   and accumulated depreciation are still in the ledger.
 */
export type FixedAssetDiffNote = 'legacyDisposed';

export interface FixedAssetRegisterDiff {
  accountId: string;
  accountNumber: string;
  name: string;
  gl: Decimal;
  register: Decimal;
  /** gl - register. */
  difference: Decimal;
  note?: FixedAssetDiffNote;
}

const ZERO = new Prisma.Decimal(0);

/** What the assets disposed of without a journal may have left on an account, signed like its balance. */
function legacyLeftOn(account: { id: string; rootType: string }, rows: readonly LegacyDisposedRow[]): Decimal {
  const sum = (own: LegacyDisposedRow[], key: 'cost' | 'accumulated') => own.reduce((total, r) => total.add(r[key]), ZERO);
  return computeImpactDecimal(
    account.rootType,
    sum(rows.filter((r) => r.assetAccountId === account.id), 'cost'),
    sum(rows.filter((r) => r.accumulatedDepAccountId === account.id), 'accumulated'),
  );
}

/**
 * The part of `difference` that `left` explains: never more than the difference itself, and nothing when
 * they point different ways. An old disposal the accountant already journalled by hand has no difference
 * left, so it must not become a finding. The cost: a smaller difference the other way on the same account
 * only lowers the explained part until the old disposal is journalled.
 */
function explainedBy(difference: Decimal, left: Decimal): Decimal {
  if (difference.isZero() || left.isZero() || difference.isNegative() !== left.isNegative()) return ZERO;
  return difference.abs().lt(left.abs()) ? difference : left;
}

/**
 * The accounts whose ledger balance at the end of `asOf` differs from the asset register: every account
 * the register uses, plus those mapped to FIXED_ASSET or ACCUM_DEPRECIATION (a balance no asset was
 * registered for). [] = the register matches.
 *
 * An account has up to two rows, which add up to its balance and its difference: what the assets
 * disposed of without a journal explain (note legacyDisposed, register 0), and the rest without a note.
 */
export async function findFixedAssetRegisterDiffs(db: Db, { asOf }: { asOf: Day }): Promise<FixedAssetRegisterDiff[]> {
  const { accounts: registered, legacyDisposed } = await assetRegisterAsOf(db, asOf);
  const register = new Map(registered.map((r) => [r.accountId, r.register]));
  const accounts = await db.account.findMany({
    where: { OR: [
      { id: { in: [...register.keys()] } },
      { systemAccountMappings: { some: { role: { in: [...ASSET_REGISTER_ROLES] } } } },
    ] },
    select: { id: true, accountNumber: true, name: true, rootType: true },
    orderBy: { accountNumber: 'asc' },
  });
  const balances = await accountBalancesAsOf(db, asOf, { accountIds: accounts.map((a) => a.id) });

  return accounts.flatMap((account): FixedAssetRegisterDiff[] => {
    const { id: accountId, accountNumber, name } = account;
    const gl = balances.get(accountId)?.balance ?? ZERO;
    const own = register.get(accountId) ?? ZERO;
    const explained = explainedBy(gl.sub(own), legacyLeftOn(account, legacyDisposed));
    const rest = gl.sub(explained);
    const rows: FixedAssetRegisterDiff[] = [
      { accountId, accountNumber, name, gl: explained, register: ZERO, difference: explained, note: 'legacyDisposed' },
      { accountId, accountNumber, name, gl: rest, register: own, difference: rest.sub(own) },
    ];
    return rows.filter((row) => !row.difference.isZero());
  });
}

/**
 * Assets in use whose cost and accumulated depreciation nobody has confirmed against the ledger. They
 * explain most differences of a chart that was in use before the register, and cannot be disposed of yet.
 */
export function countUnconfirmedLegacyAssets(db: Db): Promise<number> {
  const source: AcquisitionSource = 'LEGACY';
  return db.fixedAsset.count({ where: { acquisitionSource: source, status: 'Active' } });
}

export interface OrphanDepreciationJournal {
  journalId: string;
  entryNumber: string;
  day: Day;
  narration: string | null;
  /** Total debit of the journal. */
  amount: Decimal;
}

/**
 * Depreciation journals in the books that no posted schedule row points at: a month posted twice, or a
 * row whose link was lost. Their amount is on the accumulated account and in expense, in no asset. One
 * from before journals had a source is known by its DEP- number.
 */
export async function findOrphanDepreciationJournals(db: Db): Promise<OrphanDepreciationJournal[]> {
  const rows = await db.$queryRaw<Array<{ journalId: string; entryNumber: string; date: Date; narration: string | null; amount: Decimal }>>`
    SELECT je.id AS "journalId", je.entry_number AS "entryNumber", je.date, je.narration,
      (SELECT COALESCE(SUM(ji.debit), 0) FROM journal_entry_accounts ji WHERE ji.journal_entry_id = je.id) AS amount
    FROM journal_entries je
    WHERE (je.source_type = 'DEPRECIATION' OR (je.source_type IS NULL AND je.entry_number LIKE 'DEP-%'))
      AND je.status NOT IN ('Draft', 'Cancelled') AND je.reversed_by_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM depreciation_entries de WHERE de.journal_entry_id = je.id AND de.is_posted)
    ORDER BY je.date, je.entry_number`;
  return rows.map(({ date, amount, ...row }) => ({ ...row, day: businessDayOf(date), amount: new Prisma.Decimal(amount) }));
}
