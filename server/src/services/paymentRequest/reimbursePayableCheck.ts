// The reimbursement payable against the payment requests that own it, per account, as of a day (plan
// step 10 §2.8 row shape, PR-10.P2): approved reimbursements booked and not paid by that day, plus
// what employees spent beyond an advance until its settlement pays it out. Detection only.

import { Prisma, type PrismaClient } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { accountBalancesAsOf, type Day } from '../ledger/ledgerQueries';
import { accountHolding, loadRoleTrail, type RoleTrail } from '../ledger/roleAccountTrail';
import { ACTIVE_REQUEST_JOURNAL } from '../paymentRequestJournals';

type Db = Prisma.TransactionClient | PrismaClient;
type Decimal = Prisma.Decimal;

/** remapResidue: the role left an account that a reimbursement was booked on; sweep it (Settings > System Accounts). */
export type ReimburseDiffNote = 'remapResidue';

export interface ReimbursePayableDiff {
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

const ZERO = new Prisma.Decimal(0);
const utcDay = (day: Day): Date => new Date(`${day}T00:00:00.000Z`);

interface Register {
  amounts: Map<string, Decimal>;
  /** Accounts a reclass took a reimbursement away from. */
  left: Set<string>;
}

/** Booked reimbursements still owed on `asOf`. One that is cancelled is not owed, whatever its journals say. */
async function openAccruals(db: Db, trail: RoleTrail, asOf: Day): Promise<Register> {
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
  const register: Register = { amounts: new Map(), left: new Set() };
  for (const { journalEntry, paymentRequest: pr } of rows) {
    if (pr.status === 'PAID' && pr.paymentDate && businessDayOf(pr.paymentDate) <= asOf) continue;
    for (const { accountId, credit } of journalEntry.items) {
      const held = accountHolding(trail, { accountId, postedAt: journalEntry.createdAt }, asOf);
      if (held !== accountId) register.left.add(accountId);
      register.amounts.set(held, (register.amounts.get(held) ?? ZERO).add(credit));
    }
  }
  return register;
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

/**
 * The accounts whose ledger balance at the end of `asOf` differs from what the payment requests owe on
 * them: the EMPLOYEE_REIMBURSE_PAYABLE account, every account holding a booked reimbursement, and the
 * accounts a reclass took one from. [] = they match.
 */
export async function findReimbursePayableDiffs(db: Db, { asOf }: { asOf: Day }): Promise<ReimbursePayableDiff[]> {
  const mapped = await db.systemAccountMapping.findMany({ where: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' }, select: { accountId: true } });
  const trail = await loadRoleTrail(db, 'EMPLOYEE_REIMBURSE_PAYABLE');
  const { amounts, left } = await openAccruals(db, trail, asOf);
  const ids = [...new Set([...mapped.map((m) => m.accountId), ...amounts.keys(), ...left])];
  const overspend = await openOverspend(db, ids, asOf);
  const accounts = await db.account.findMany({
    where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true }, orderBy: { accountNumber: 'asc' },
  });
  const ledger = await accountBalancesAsOf(db, asOf, { accountIds: ids });
  return accounts
    .map(({ id, accountNumber, name }): ReimbursePayableDiff => {
      const row = ledger.get(id);
      const gl = row ? row.credit.sub(row.debit) : ZERO;
      const register = (amounts.get(id) ?? ZERO).add(overspend.get(id) ?? ZERO);
      return { accountId: id, accountNumber, name, gl, register, difference: gl.sub(register), ...(left.has(id) ? { note: 'remapResidue' as const } : {}) };
    })
    .filter((r) => !r.difference.isZero());
}
