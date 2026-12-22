// Employee advance sub-ledger against the general ledger, per account, as of a day (plan step 10 §2.8,
// PR-10.E2a; E8-R11). The health check passes today, the year-end check (10.X1) the last day of the year
// being closed. Detection only.
import { Prisma, type PrismaClient } from '@prisma/client';
import { businessDayOf } from '../utils/businessDate';
import { advancesPerAccount, loadAdvanceFacts, type AdvanceFacts } from './employeeAdvanceLedger';
import { accountBalancesAsOf, type Day } from './ledger/ledgerQueries';
import { loadFormerRoleMoves } from './ledger/partyRules';
import { loadRoleTrail, type RoleTrail } from './ledger/roleAccountTrail';
import { findFormerResidues } from './systemAccountRemap';

type Db = Prisma.TransactionClient | PrismaClient;
type Decimal = Prisma.Decimal;

/**
 * Why an account differs, as a code the client translates (auth:healthCheck.note.<code>):
 *   remapResidue   a role move took along an advance or settlement that was cancelled later, or a
 *                  settlement credited the former account: sweep it (Settings > System Accounts);
 *   sharedAccount  another system account role uses this account too, so its balance also holds that
 *                  role's amounts.
 */
export type AdvanceDiffNote = 'remapResidue' | 'sharedAccount';

export interface AdvanceAccountRow {
  accountId: string;
  accountNumber: string;
  name: string;
  gl: Decimal;
  register: Decimal;
  /** gl - register. */
  difference: Decimal;
  note?: AdvanceDiffNote;
}

const ZERO = new Prisma.Decimal(0);

/** The accounts the role still had on `asOf` and has left since. */
async function accountsLeftAfter(db: Db, asOf: Day): Promise<string[]> {
  const moves = (await loadFormerRoleMoves(db)).filter((m) => m.role === 'EMPLOYEE_ADVANCE');
  return moves.filter((m) => asOf < businessDayOf(m.movedAt)).map((m) => m.accountId);
}

/** Both ends of the residues a sweep would move, when the role moved between them on or before `asOf`. */
async function residueAccounts(db: Db, trail: RoleTrail, asOf: Day): Promise<Set<string>> {
  const left = new Set(trail.steps.filter((s) => s.day <= asOf).map((s) => s.fromAccountId));
  const residues = (await findFormerResidues(db, 'EMPLOYEE_ADVANCE')).filter((r) => left.has(r.fromAccountId));
  return new Set(residues.flatMap((r) => [r.fromAccountId, r.toAccountId]));
}

/**
 * Every account the sub-ledger uses on `asOf`, the EMPLOYEE_ADVANCE account, and the former ones that
 * had the role then or hold a residue, with the ledger balance next to the advances standing on it.
 */
export async function compareAdvanceAccounts(db: Db, asOf: Day, facts?: AdvanceFacts): Promise<AdvanceAccountRow[]> {
  const trail = await loadRoleTrail(db, 'EMPLOYEE_ADVANCE');
  const perAccount = advancesPerAccount(facts ?? await loadAdvanceFacts(db), trail, asOf);
  const mappings = await db.systemAccountMapping.findMany({ select: { role: true, accountId: true } });
  const roleIds = mappings.filter((m) => m.role === 'EMPLOYEE_ADVANCE').map((m) => m.accountId);
  const shared = new Set(mappings.filter((m) => m.role !== 'EMPLOYEE_ADVANCE').map((m) => m.accountId));
  const residues = await residueAccounts(db, trail, asOf);

  const ids = [...new Set([...perAccount.keys(), ...roleIds, ...await accountsLeftAfter(db, asOf), ...residues])];
  const [accounts, gl] = await Promise.all([
    db.account.findMany({ where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true }, orderBy: { accountNumber: 'asc' } }),
    accountBalancesAsOf(db, asOf, { accountIds: ids }),
  ]);
  return accounts.map(({ id, accountNumber, name }): AdvanceAccountRow => {
    const held = gl.get(id)?.balance ?? ZERO;
    const register = new Prisma.Decimal(perAccount.get(id)?.toString() ?? 0);
    const row = { accountId: id, accountNumber, name, gl: held, register, difference: held.sub(register) };
    if (row.difference.isZero()) return row;
    const note = residues.has(id) ? 'remapResidue' : shared.has(id) ? 'sharedAccount' : undefined;
    return note ? { ...row, note } : row;
  });
}

/** The accounts whose ledger balance at the end of `asOf` differs from the advances standing on them; [] = the sub-ledger matches. */
export async function findEmployeeAdvanceDiffs(db: Db, { asOf }: { asOf: Day }): Promise<AdvanceAccountRow[]> {
  return (await compareAdvanceAccounts(db, asOf)).filter((row) => !row.difference.isZero());
}
