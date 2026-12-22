// Dashboard cash widgets from the ledger (E2-R20, plan step 9 PR-9.K2): GET /dashboard/cash-flow
// and GET /dashboard/cash-position. Cash = the accounts mapped to CASH, by id (E2-R19).
//
// Daily cash in/out: the active ledger lines of the cash accounts in the range, without the journal
// sources the cash flow report leaves out (OPENING, close journals: FLOW_EXCLUDED), netted per
// document (one journal or other ledger document) and business day. A document that only moves
// money between cash accounts nets to 0 and shows nowhere; one that receives 280 and pays 2.5
// commission into the bank in one journal is 277.5 in. A positive net is cash in, a negative one
// cash out, so in - out over a range = the cash flow report's net change for that range, whatever
// module posted the journal (payment, payment request, cash book, manual journal).
//
// One grouped SQL query through ledgerQueries.documentNetsByDay (documents netted, then summed per
// day, in the database); Decimal until the response.
import { Prisma } from '@prisma/client';
import { systemAccounts } from '../systemAccounts';
import { accountBalancesAsOf, documentNetsByDay, type Day } from '../ledger/ledgerQueries';
import { compareAccountNumber } from '../../utils/accountSort';
import { FLOW_EXCLUDED } from './cashFlow';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account' | 'systemAccountMapping'>;
type Decimal = Prisma.Decimal;

const ZERO = new Prisma.Decimal(0);
const money = (d: Decimal): number => d.toDecimalPlaces(2).toNumber();

export interface CashDay {
  date: Day;
  cashIn: number;
  cashOut: number;
}

export interface DailyCashFlow {
  startDate: Day;
  endDate: Day;
  days: CashDay[];
  totalIn: number;
  totalOut: number;
  /** totalIn - totalOut = the cash flow report's netChange for the same range. */
  net: number;
}

/** Cash in and out per business day of the inclusive range start..end. */
export async function computeDailyCashFlow(db: Db, range: { start: Day; end: Day }): Promise<DailyCashFlow> {
  const cashIds = await systemAccounts.getCashAccountIds(db);
  const days = await documentNetsByDay(db, range, { accountIds: cashIds, excludeSourceTypes: FLOW_EXCLUDED });
  const totalIn = days.reduce((s, d) => s.add(d.netDebit), ZERO);
  const totalOut = days.reduce((s, d) => s.add(d.netCredit), ZERO);
  return {
    startDate: range.start,
    endDate: range.end,
    days: days.map((d) => ({ date: d.day, cashIn: money(d.netDebit), cashOut: money(d.netCredit) })),
    totalIn: money(totalIn),
    totalOut: money(totalOut),
    net: money(totalIn.sub(totalOut)),
  };
}

export interface CashPosition {
  asOf: Day;
  accounts: Array<{ accountId: string; accountNumber: string; name: string; balance: number }>;
  /** Every CASH-mapped account's ledger balance = the balance-sheet cash and the cash flow closing cash. */
  total: number;
}

/**
 * Ledger balance per CASH-mapped account at the end of `asOf`. An inactive or group account is listed
 * only while it holds a balance, so the rows always add up to the total.
 */
export async function computeCashPosition(db: Db, asOf: Day): Promise<CashPosition> {
  const cashIds = await systemAccounts.getCashAccountIds(db);
  if (cashIds.length === 0) return { asOf, accounts: [], total: 0 };
  const balances = await accountBalancesAsOf(db, asOf, { accountIds: cashIds });
  const rows = await db.account.findMany({
    where: { id: { in: cashIds } },
    select: { id: true, accountNumber: true, name: true, isActive: true, isGroup: true },
  });
  const balanceOf = (id: string) => balances.get(id)?.balance ?? ZERO;
  const listed = rows
    .filter((a) => (a.isActive && !a.isGroup) || !balanceOf(a.id).isZero())
    .sort((a, b) => compareAccountNumber(a.accountNumber, b.accountNumber));
  const total = [...balances.values()].reduce((s, b) => s.add(b.balance), ZERO);
  return {
    asOf,
    accounts: listed.map((a) => ({ accountId: a.id, accountNumber: a.accountNumber, name: a.name, balance: money(balanceOf(a.id)) })),
    total: money(total),
  };
}
