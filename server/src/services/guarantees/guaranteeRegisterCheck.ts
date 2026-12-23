// Project guarantee register against the ledger, per account, as of a day (plan step 10 §2.8,
// PR-10.J2; E8-R8). The health check passes today, the year-end check (10.X1) the last day of the year
// being closed. Detection only.
import { Prisma, type PrismaClient } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { accountBalancesAsOf, type Day } from '../ledger/ledgerQueries';
import { loadFormerRoleMoves } from '../ledger/partyRules';
import { loadRoleTrail } from '../ledger/roleAccountTrail';
import { loadGuaranteeFacts, registerPerAccount, UNKNOWN_ACCOUNT, type GuaranteeAccountFigures } from './guaranteeAsOf';

type Db = Prisma.TransactionClient | PrismaClient;
type Decimal = Prisma.Decimal;

/**
 * Why an account differs, as a code the client translates (auth:healthCheck.note.<code>):
 *   accountUnknown  guarantees without a stored account; no ledger account to compare with;
 *   remapResidue    a role move took along a guarantee or settlement that was cancelled later (or is
 *                   dated later): sweep the former role account (Settings > System Accounts);
 *   sharedAccount   another system account role uses this account too, so its ledger balance also
 *                   holds that role's amounts.
 */
export type GuaranteeDiffNote = 'accountUnknown' | 'remapResidue' | 'sharedAccount';

export interface GuaranteeRegisterDiff {
  accountId: string;
  accountNumber: string;
  name: string;
  gl: Decimal;
  register: Decimal;
  /** gl - register. */
  difference: Decimal;
  note?: GuaranteeDiffNote;
}

const ZERO = new Prisma.Decimal(0);

/**
 * The accounts the role left that can hold guarantee money on `asOf`: before the day it left, or when it
 * left without the balance (the account was shared). An account emptied by the reclass is not the
 * role's afterwards. The last move counts; a sweep journal is no move.
 */
async function formerAccountsOn(db: Db, asOf: Day): Promise<string[]> {
  const moves = (await loadFormerRoleMoves(db)).filter((m) => m.role === 'PROJECT_GUARANTEE');
  const lastHistory = new Map(moves.filter((m) => m.source === 'history').map((m) => [m.accountId, businessDayOf(m.movedAt)]));
  const leftOn = new Map([...moves.map((m): [string, Day] => [m.accountId, businessDayOf(m.movedAt)]), ...lastHistory]);
  const out: string[] = [];
  for (const [accountId, day] of leftOn) {
    if (asOf < day) out.push(accountId);
    else {
      const left = (await accountBalancesAsOf(db, day, { accountIds: [accountId] })).get(accountId)?.balance ?? ZERO;
      if (!left.isZero()) out.push(accountId);
    }
  }
  return out;
}

function noteOf(accountId: string, figures: GuaranteeAccountFigures | undefined, shared: ReadonlySet<string>): GuaranteeDiffNote | undefined {
  if (accountId === UNKNOWN_ACCOUNT) return 'accountUnknown';
  if (figures && !figures.residue.isZero()) return 'remapResidue';
  return shared.has(accountId) ? 'sharedAccount' : undefined;
}

/**
 * Every account the register uses on `asOf`, plus the PROJECT_GUARANTEE account and the former ones that
 * still hold its money (a balance nobody registered), with the ledger balance next to the guarantees
 * standing on it.
 */
export async function compareGuaranteeAccounts(db: Db, asOf: Day): Promise<GuaranteeRegisterDiff[]> {
  const trail = await loadRoleTrail(db, 'PROJECT_GUARANTEE');
  const perAccount = registerPerAccount(await loadGuaranteeFacts(db), trail, asOf);
  const mappings = await db.systemAccountMapping.findMany({ select: { role: true, accountId: true } });
  const roleIds = mappings.filter((m) => m.role === 'PROJECT_GUARANTEE').map((m) => m.accountId);
  const shared = new Set(mappings.filter((m) => m.role !== 'PROJECT_GUARANTEE').map((m) => m.accountId));

  const ids = [...new Set([...perAccount.keys(), ...roleIds, ...await formerAccountsOn(db, asOf)])].filter((id) => id !== UNKNOWN_ACCOUNT);
  const accounts = await db.account.findMany({
    where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true }, orderBy: { accountNumber: 'asc' },
  });
  const gl = await accountBalancesAsOf(db, asOf, { accountIds: ids });
  const unknown = perAccount.has(UNKNOWN_ACCOUNT) ? [{ id: UNKNOWN_ACCOUNT, accountNumber: '-', name: '-' }] : [];
  return [...accounts, ...unknown].map(({ id, accountNumber, name }): GuaranteeRegisterDiff => {
    const held = gl.get(id)?.balance ?? ZERO;
    const register = new Prisma.Decimal(perAccount.get(id)?.register.toString() ?? 0);
    const note = noteOf(id, perAccount.get(id), shared);
    return { accountId: id, accountNumber, name, gl: held, register, difference: held.sub(register), ...(note ? { note } : {}) };
  });
}

/** The accounts whose ledger balance at the end of `asOf` differs from the guarantees standing on them; [] = the register matches. */
export async function findGuaranteeRegisterDiffs(db: Db, { asOf }: { asOf: Day }): Promise<GuaranteeRegisterDiff[]> {
  return (await compareGuaranteeAccounts(db, asOf)).filter((row) => !row.difference.isZero());
}
