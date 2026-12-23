// GET /api/payment-requests/advances (plan step 10 PR-10.E2a): the employee advance sub-ledger on a day,
// one row per employee with the documents still open.
import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { firstString, parseDateParam, parseListPaging } from '../utils/listQuery';
import { compareAdvanceAccounts } from './employeeAdvanceCheck';
import { advanceStandings, loadAdvanceFacts, type EmployeeStanding } from './employeeAdvanceLedger';
import { rangeBounds } from './ledger/ledgerQueries';

type Db = Prisma.TransactionClient | PrismaClient;

const totalOf = (rows: readonly EmployeeStanding[], pick: (s: EmployeeStanding) => Decimal): number =>
  rows.reduce((sum, s) => sum.plus(pick(s)), new Decimal(0)).toNumber();

/**
 * Employees with an advance open at the end of `asOf` (default today). `search` filters by name;
 * `totals` cover every matching employee, not only the page. With `employeeId` only that person's advances
 * are read and `accounts` is null: the comparison with the ledger needs all of them.
 */
export async function listEmployeeAdvances(
  db: Db, query: Record<string, unknown>, only: { employeeId?: string } = {}, now: Date = new Date(),
) {
  const parsed = parseDateParam(query.asOf);
  if (parsed === null) throw new BusinessError('Format tanggal harus YYYY-MM-DD.');
  const asOf = parsed ?? businessToday(now);
  rangeBounds({ end: asOf }); // refuses a day that does not exist (2026-02-30), also without the comparison below
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });

  const facts = await loadAdvanceFacts(db, only.employeeId);
  const standings = advanceStandings(facts, asOf);
  const users = await db.user.findMany({
    where: { id: { in: standings.flatMap((s) => (s.employeeId ? [s.employeeId] : [])) } },
    select: { id: true, fullName: true, isActive: true },
  });
  const userOf = new Map(users.map((u) => [u.id, u]));
  const nameOf = (s: EmployeeStanding): string | null => userOf.get(s.employeeId ?? '')?.fullName ?? null;
  const search = firstString(query.search)?.toLowerCase();
  const matching = search ? standings.filter((s) => nameOf(s)?.toLowerCase().includes(search)) : standings;
  const accounts = only.employeeId ? null : await compareAdvanceAccounts(db, asOf, facts);

  return {
    data: matching.slice(skip, skip + limit).map((s) => ({
      employeeId: s.employeeId,
      name: nameOf(s),
      isActive: userOf.get(s.employeeId ?? '')?.isActive ?? null,
      balance: s.balance.toNumber(),
      requestBalance: s.requestBalance.toNumber(),
      cashBookBalance: s.cashBookBalance.toNumber(),
      oldestDays: s.oldestDays,
      documents: s.documents.map((d) => ({ ...d, amount: d.amount.toNumber(), remaining: d.remaining.toNumber() })),
    })),
    total: matching.length,
    page,
    limit,
    asOf,
    totals: {
      balance: totalOf(matching, (s) => s.balance),
      requestBalance: totalOf(matching, (s) => s.requestBalance),
      cashBookBalance: totalOf(matching, (s) => s.cashBookBalance),
    },
    accounts: accounts && accounts.map((a) => ({
      accountId: a.accountId, accountNumber: a.accountNumber, name: a.name,
      gl: a.gl.toNumber(), register: a.register.toNumber(), difference: a.difference.toNumber(), note: a.note ?? null,
    })),
  };
}
