/**
 * Employee advance sub-ledger (E8-R11, plan step 10 PR-10.E2a): who holds advance money at the end of a
 * business day, per document, and on which account it stands. Two sources:
 *   - payment requests: the payment, less the advance_amount of its payment_request_journals;
 *   - the cash book: uang_muka rows less terima_kasbon rows.
 *
 * Days are JOURNAL days and only active journals count, so a cancelled payment, settlement or cash book
 * journal is on no date, like its ledger rows. Rows without an employee are a group of their own.
 *
 * The advance stands on the account it was posted to, followed over the reclass journals of role moves
 * (ledger/roleAccountTrail.ts). A settlement counts on the account that holds its advance on the day
 * asked for, whenever it was written; employeeAdvanceCheck.ts compares the result with the ledger.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf, daysBetween } from '../utils/businessDate';
import { loadPostedAdvanceRows, type PostedAdvanceRow } from './cashBookEmployee';
import { loadFormerRoleMoves } from './ledger/partyRules';
import { accountHolding, type RoleTrail } from './ledger/roleAccountTrail';
import { ACTIVE_REQUEST_JOURNAL } from './paymentRequestJournals';
import { isAdvanceKind } from './paymentRequestRules';

type Db = Prisma.TransactionClient | PrismaClient;

const ZERO = new Decimal(0);
const sum = (amounts: readonly Decimal[]): Decimal => amounts.reduce((total, a) => total.plus(a), ZERO);

/** An advance paid through a payment request, with what its settlement journals cleared. */
export interface RequestAdvance {
  id: string;
  number: string;
  employeeId: string;
  description: string;
  /** Today's status; null = paid without a settlement. */
  settlementStatus: string | null;
  accountId: string;
  journalEntryId: string;
  postedAt: Date;
  day: string;
  amount: Decimal;
  cleared: ReadonlyArray<{ day: string; amount: Decimal }>;
}

export interface AdvanceFacts {
  requests: readonly RequestAdvance[];
  cashBook: readonly PostedAdvanceRow[];
}

const requestSelect = {
  id: true, number: true, requesterId: true, purpose: true, settlementStatus: true,
  type: { select: { kind: true } },
  journalEntry: {
    select: {
      id: true, date: true, createdAt: true,
      items: { where: { debit: { gt: 0 } }, select: { accountId: true, debit: true, account: { select: { rootType: true } } } },
    },
  },
  journals: { where: ACTIVE_REQUEST_JOURNAL, select: { advanceAmount: true, journalEntry: { select: { date: true } } } },
} satisfies Prisma.PaymentRequestSelect;

/**
 * Paid requests whose payment put the money on an advance account. The payment journal decides, because
 * the kind of a request type can be edited after the payment: one debit line, on an account that has or
 * had the role, or on any asset account for an advance request (a role move from before the move
 * history is not known).
 */
async function loadRequestAdvances(db: Db, employeeId?: string): Promise<RequestAdvance[]> {
  const [mapped, moves] = await Promise.all([
    db.systemAccountMapping.findMany({ where: { role: 'EMPLOYEE_ADVANCE' }, select: { accountId: true } }),
    loadFormerRoleMoves(db),
  ]);
  const roleAccounts = new Set([...mapped, ...moves.filter((m) => m.role === 'EMPLOYEE_ADVANCE')].map((m) => m.accountId));
  const requests = await db.paymentRequest.findMany({
    where: {
      ...(employeeId ? { requesterId: employeeId } : {}),
      journalEntry: { is: { status: { not: 'Cancelled' } } },
      OR: [
        { type: { kind: { in: ['CASH_ADVANCE', 'TRAVEL'] } } },
        { settlementStatus: { not: null } },
        { journalEntry: { is: { items: { some: { debit: { gt: 0 }, accountId: { in: [...roleAccounts] } } } } } },
      ],
    },
    select: requestSelect,
    orderBy: { number: 'asc' },
  });
  return requests.flatMap((r): RequestAdvance[] => {
    const [item, ...others] = r.journalEntry?.items ?? [];
    if (!r.journalEntry || !item || others.length > 0) return [];
    const isAdvance = isAdvanceKind(r.type.kind) || r.settlementStatus !== null;
    if (!roleAccounts.has(item.accountId) && !(isAdvance && item.account.rootType === 'ASSET')) return [];
    return [{
      id: r.id, number: r.number, employeeId: r.requesterId, description: r.purpose, settlementStatus: r.settlementStatus,
      accountId: item.accountId, journalEntryId: r.journalEntry.id, postedAt: r.journalEntry.createdAt,
      day: businessDayOf(r.journalEntry.date), amount: new Decimal(item.debit.toString()),
      cleared: r.journals.map((j) => ({ day: businessDayOf(j.journalEntry.date), amount: new Decimal(j.advanceAmount.toString()) })),
    }];
  });
}

/** Every advance document with an active journal, or those of one employee. */
export async function loadAdvanceFacts(db: Db, employeeId?: string): Promise<AdvanceFacts> {
  const [requests, cashBook] = await Promise.all([
    loadRequestAdvances(db, employeeId),
    loadPostedAdvanceRows(db, employeeId ? { employeeIds: [employeeId] } : {}),
  ]);
  return { requests, cashBook };
}

/** What is left of a paid advance at the end of `asOf`; 0 before it was paid. */
function requestRemaining(r: RequestAdvance, asOf: string): Decimal {
  return r.day > asOf ? ZERO : r.amount.minus(sum(r.cleared.filter((c) => c.day <= asOf).map((c) => c.amount)));
}

/** The advances per holding account at the end of `asOf`. An account whose advances are all cleared stays, with 0. */
export function advancesPerAccount(facts: AdvanceFacts, trail: RoleTrail, asOf: string): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  const add = (posted: { accountId: string; postedAt: Date }, amount: Decimal): void => {
    const accountId = accountHolding(trail, posted, asOf);
    out.set(accountId, (out.get(accountId) ?? ZERO).plus(amount));
  };
  for (const r of facts.requests) if (r.day <= asOf) add(r, requestRemaining(r, asOf));
  for (const r of facts.cashBook) if (r.day <= asOf) add(r, r.amount);
  return out;
}

/**
 * What is still open of an employee's cash book rows (signed amounts, oldest first). Returns are not
 * tied to an advance, so they close the oldest one first; returns above the advances stay open as negative
 * amounts. The open amounts add up to the balance.
 */
export function openAmounts(amounts: readonly Decimal[]): Decimal[] {
  const total = sum(amounts);
  const larger = total.isNegative() ? -1 : 1;
  const isLarger = (a: Decimal): boolean => a.times(larger).gt(0);
  let toClose = sum(amounts.filter((a) => !isLarger(a))).abs();
  return amounts.map((a) => {
    if (!isLarger(a)) return ZERO;
    const closed = Decimal.min(toClose, a.abs());
    toClose = toClose.minus(closed);
    return a.minus(closed.times(larger));
  });
}

export interface OpenAdvance {
  source: 'REQUEST' | 'CASH_BOOK';
  /** Payment request id, or cash book row id. */
  id: string;
  number: string;
  journalEntryId: string;
  day: string;
  description: string;
  /** As posted: negative for a return. */
  amount: Decimal;
  remaining: Decimal;
  ageDays: number;
  settlementStatus: string | null;
}

export interface EmployeeStanding {
  /** null = cash book rows without an employee. */
  employeeId: string | null;
  balance: Decimal;
  requestBalance: Decimal;
  cashBookBalance: Decimal;
  /** Age of the oldest advance still open. */
  oldestDays: number;
  /** Oldest first; their `remaining` adds up to `balance`. */
  documents: OpenAdvance[];
}

function standingOf(employeeId: string | null, facts: AdvanceFacts, asOf: string): EmployeeStanding {
  const requests = facts.requests.map((r): OpenAdvance => ({
    source: 'REQUEST', id: r.id, number: r.number, journalEntryId: r.journalEntryId, day: r.day, description: r.description,
    amount: r.amount, remaining: requestRemaining(r, asOf), ageDays: daysBetween(r.day, asOf), settlementStatus: r.settlementStatus,
  }));
  const amounts = facts.cashBook.map((r) => r.amount);
  // Rows without an employee may belong to different people: none of them closes another.
  const open = employeeId === null ? amounts : openAmounts(amounts);
  const cashBook = facts.cashBook.map((r, i): OpenAdvance => ({
    source: 'CASH_BOOK', id: r.id, number: r.number, journalEntryId: r.journalEntryId, day: r.day, description: r.description,
    amount: r.amount, remaining: open[i], ageDays: daysBetween(r.day, asOf), settlementStatus: null,
  }));
  const requestBalance = sum(requests.map((d) => d.remaining));
  const cashBookBalance = sum(cashBook.map((d) => d.remaining));
  const documents = [...requests, ...cashBook].filter((d) => !d.remaining.isZero()).sort((a, b) => a.day.localeCompare(b.day));
  return {
    employeeId, balance: requestBalance.plus(cashBookBalance), requestBalance, cashBookBalance, documents,
    oldestDays: Math.max(0, ...documents.filter((d) => d.remaining.gt(0)).map((d) => d.ageDays)),
  };
}

function groupByEmployee<T extends { employeeId: string | null }>(docs: readonly T[]): Map<string | null, T[]> {
  const out = new Map<string | null, T[]>();
  for (const d of docs) out.set(d.employeeId, [...(out.get(d.employeeId) ?? []), d]);
  return out;
}

/** Everyone with something open at the end of `asOf`: rows without an employee first, then the largest balance. */
export function advanceStandings(facts: AdvanceFacts, asOf: string): EmployeeStanding[] {
  const requests = groupByEmployee(facts.requests.filter((r) => r.day <= asOf));
  const cashBook = groupByEmployee(facts.cashBook.filter((r) => r.day <= asOf));
  return [...new Set([...requests.keys(), ...cashBook.keys()])]
    .map((id) => standingOf(id, { requests: requests.get(id) ?? [], cashBook: cashBook.get(id) ?? [] }, asOf))
    .filter((s) => s.documents.length > 0)
    .sort((a, b) => Number(b.employeeId === null) - Number(a.employeeId === null) || b.balance.cmp(a.balance)
      || String(a.employeeId).localeCompare(String(b.employeeId)));
}
