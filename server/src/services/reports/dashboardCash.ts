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
// Lines are read through ledgerQueries.ledgerLines, page after page until the last one (no take),
// and summed in Decimal; only the response is in numbers.
import { Prisma } from '@prisma/client';
import { systemAccounts } from '../systemAccounts';
import { accountBalancesAsOf, ledgerLines, type Day, type LedgerLine } from '../ledger/ledgerQueries';
import { compareAccountNumber } from '../../utils/accountSort';
import { FLOW_EXCLUDED } from './cashFlow';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account' | 'systemAccountMapping'>;
type Decimal = Prisma.Decimal;

/** Lines per ledgerLines page while summing the cash days. */
export const CASH_DAYS_PAGE = 2000;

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

type CashLine = Pick<LedgerLine, 'day' | 'referenceType' | 'referenceId' | 'debit' | 'credit'>;

/** Net cash (debit - credit) per document and business day of cash lines, summed per day (pure). */
export function cashDaysFromLines(lines: Iterable<CashLine>): { days: Array<{ date: Day; cashIn: Decimal; cashOut: Decimal }>; totalIn: Decimal; totalOut: Decimal } {
  const perDocument = new Map<string, { day: Day; net: Decimal }>();
  for (const l of lines) {
    const key = `${l.day}|${l.referenceType}|${l.referenceId}`;
    const entry = perDocument.get(key) ?? { day: l.day, net: ZERO };
    perDocument.set(key, { day: l.day, net: entry.net.add(l.debit).sub(l.credit) });
  }
  const perDay = new Map<Day, { cashIn: Decimal; cashOut: Decimal }>();
  for (const { day, net } of perDocument.values()) {
    if (net.isZero()) continue;
    const d = perDay.get(day) ?? { cashIn: ZERO, cashOut: ZERO };
    perDay.set(day, net.isPositive() ? { ...d, cashIn: d.cashIn.add(net) } : { ...d, cashOut: d.cashOut.sub(net) });
  }
  const days = [...perDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, ...v }));
  return {
    days,
    totalIn: days.reduce((s, d) => s.add(d.cashIn), ZERO),
    totalOut: days.reduce((s, d) => s.add(d.cashOut), ZERO),
  };
}

/** Every flow line of every cash account in the range, read page by page. */
async function* cashLines(db: Db, cashIds: readonly string[], range: { start: Day; end: Day }): AsyncGenerator<LedgerLine> {
  for (const accountId of cashIds) {
    let cursor: string | null = null;
    do {
      const page = await ledgerLines(db, accountId, range, { cursor, limit: CASH_DAYS_PAGE }, { excludeSourceTypes: FLOW_EXCLUDED });
      yield* page.lines;
      cursor = page.nextCursor;
    } while (cursor);
  }
}

/** Cash in and out per business day of the inclusive range start..end. */
export async function computeDailyCashFlow(db: Db, range: { start: Day; end: Day }): Promise<DailyCashFlow> {
  const cashIds = await systemAccounts.getCashAccountIds(db);
  const collected: LedgerLine[] = [];
  for await (const line of cashLines(db, cashIds, range)) collected.push(line);
  const { days, totalIn, totalOut } = cashDaysFromLines(collected);
  return {
    startDate: range.start,
    endDate: range.end,
    days: days.map((d) => ({ date: d.date, cashIn: money(d.cashIn), cashOut: money(d.cashOut) })),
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
