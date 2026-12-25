// The reimbursement payable against the payment requests that own it, per account, as of a day (plan
// step 10 §2.8 row shape, PR-10.P2; the health check passes today, the year-end check the last day of the year): approved reimbursements booked and not paid by that day, plus
// what employees spent beyond an advance until its settlement pays it out. Detection only.

import { Prisma, type PrismaClient } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { accountBalancesAsOf, type Day } from '../ledger/ledgerQueries';
import { loadFormerRoleMoves } from '../ledger/partyRules';
import { accountHolding, loadRoleTrail, type RoleTrail } from '../ledger/roleAccountTrail';
import { ACTIVE_REQUEST_JOURNAL } from '../paymentRequestJournals';
import { findFormerResidues } from '../systemAccountRemap';

type Db = Prisma.TransactionClient | PrismaClient;
type Decimal = Prisma.Decimal;

/**
 * remapResidue: a journal voided after the role moved left its amount on the former account, and the
 * opposite on the account that took the balance over; both rows carry the note until the sweep
 * (Settings > System Accounts).
 */
export type ReimburseDiffNote = 'remapResidue';

export interface ReimbursePayableRow {
  accountId: string;
  accountNumber: string;
  name: string;
  /** Credit minus debit. */
  gl: Decimal;
  register: Decimal;
  /** gl - register. */
  difference: Decimal;
  note?: ReimburseDiffNote;
}

const ROLE = 'EMPLOYEE_REIMBURSE_PAYABLE';
const ZERO = new Prisma.Decimal(0);
const utcDay = (day: Day): Date => new Date(`${day}T00:00:00.000Z`);

/** Booked reimbursements still owed on `asOf`. One that is cancelled is not owed, whatever its journals say. */
async function openAccruals(db: Db, trail: RoleTrail, asOf: Day): Promise<Map<string, Decimal>> {
  const rows = await db.paymentRequestJournal.findMany({
    where: {
      kind: 'ACCRUAL',
      journalEntry: { ...ACTIVE_REQUEST_JOURNAL.journalEntry, date: { lte: utcDay(asOf) } },
      paymentRequest: { status: { in: ['APPROVED', 'PAID'] } },
    },
    select: {
      journalEntry: { select: { createdAt: true, items: { where: { credit: { gt: 0 } }, select: { accountId: true, credit: true } } } },
      paymentRequest: { select: { status: true, paymentDate: true } },
    },
  });
  const amounts = new Map<string, Decimal>();
  for (const { journalEntry, paymentRequest: pr } of rows) {
    if (pr.status === 'PAID' && pr.paymentDate && businessDayOf(pr.paymentDate) <= asOf) continue;
    for (const { accountId, credit } of journalEntry.items) {
      const held = accountHolding(trail, { accountId, postedAt: journalEntry.createdAt }, asOf);
      amounts.set(held, (amounts.get(held) ?? ZERO).add(credit));
    }
  }
  return amounts;
}

/** What settlements raised on the payable and had not paid out by `asOf` (they do both, on their own days). */
async function openOverspend(db: Db, accountIds: readonly string[], asOf: Day): Promise<Map<string, Decimal>> {
  const sums = await db.journalItem.groupBy({
    by: ['accountId'],
    where: {
      accountId: { in: [...accountIds] },
      journalEntry: { status: { not: 'Cancelled' }, date: { lte: utcDay(asOf) }, paymentRequestJournal: { kind: 'SETTLEMENT' } },
    },
    _sum: { debit: true, credit: true },
  });
  return new Map(sums.map((s) => [s.accountId, (s._sum.credit ?? ZERO).sub(s._sum.debit ?? ZERO)]));
}

/** The accounts the role still had on `asOf` and has left since. */
async function accountsLeftAfter(db: Db, asOf: Day): Promise<string[]> {
  const moves = (await loadFormerRoleMoves(db)).filter((m) => m.role === ROLE);
  return moves.filter((m) => asOf < businessDayOf(m.movedAt)).map((m) => m.accountId);
}

/**
 * Every account the payable uses on `asOf`: the EMPLOYEE_REIMBURSE_PAYABLE account, the ones it left
 * after that day, every account holding a booked reimbursement, and the former accounts of the role
 * that a sweep would still empty, whatever became of their requests, with the ledger balance next to
 * what the payment requests owe on it.
 */
export async function compareReimbursePayableAccounts(db: Db, asOf: Day): Promise<ReimbursePayableRow[]> {
  const mapped = await db.systemAccountMapping.findMany({ where: { role: ROLE }, select: { accountId: true } });
  const trail = await loadRoleTrail(db, ROLE);
  const amounts = await openAccruals(db, trail, asOf);
  const residues = (await findFormerResidues(db, ROLE, asOf)).map((r) => ({
    former: r.fromAccountId,
    // Where the balance went (from the start of the trail), and where a sweep takes the rest.
    receivers: [accountHolding(trail, { accountId: r.fromAccountId, postedAt: new Date(0) }, asOf), r.toAccountId],
  }));
  const ids = [...new Set([...mapped.map((m) => m.accountId), ...amounts.keys(), ...await accountsLeftAfter(db, asOf), ...residues.flatMap((r) => [r.former, ...r.receivers])])];
  const overspend = await openOverspend(db, ids, asOf);
  const accounts = await db.account.findMany({
    where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true }, orderBy: { accountNumber: 'asc' },
  });
  const ledger = await accountBalancesAsOf(db, asOf, { accountIds: ids });
  const rows = accounts.map(({ id, accountNumber, name }): ReimbursePayableRow => {
    const row = ledger.get(id);
    const gl = row ? row.credit.sub(row.debit) : ZERO;
    const register = (amounts.get(id) ?? ZERO).add(overspend.get(id) ?? ZERO);
    return { accountId: id, accountNumber, name, gl, register, difference: gl.sub(register) };
  });
  // A former account still holding its own open requests (the role moved without the balance) matches: no note.
  const differing = new Set(rows.filter((r) => !r.difference.isZero()).map((r) => r.accountId));
  const noted = new Set(residues.filter((r) => differing.has(r.former)).flatMap((r) => [r.former, ...r.receivers]));
  return rows.map((r) => (differing.has(r.accountId) && noted.has(r.accountId) ? { ...r, note: 'remapResidue' as const } : r));
}

/** The accounts whose ledger balance at the end of `asOf` differs from what the payment requests owe on them; [] = they match. */
export async function findReimbursePayableDiffs(db: Db, { asOf }: { asOf: Day }): Promise<ReimbursePayableRow[]> {
  return (await compareReimbursePayableAccounts(db, asOf)).filter((r) => !r.difference.isZero());
}
