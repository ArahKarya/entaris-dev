// Expenses of a year that the ledger books in another one (plan step 10 PR-10.X1, E8-R9): what employees
// spent in the year, by the expense date of a reimbursement or of an advance settlement, and what of it
// has no expense journal in that year. Read by the year-close checklist (registerCloseChecks.ts), which
// only warns. Vendor payments and other requests are left out (plan step 10 §9.2).
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { businessDay } from '../../utils/periodGuard';
import type { CloseCheckYear } from '../fiscalYearCloseTypes';
import type { PrKind, PrStatus } from '../paymentRequestRules';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

const ZERO = new Prisma.Decimal(0);

/** A reimbursement nobody asks for (yet): never submitted, refused or withdrawn. */
const UNCLAIMED: readonly PrStatus[] = ['DRAFT', 'REJECTED', 'CANCELLED'];

export interface DatedAmount {
  /** Business day; null for a line saved before expense dates were required. */
  day: string | null;
  amount: Decimal;
}

export interface BookedAmount extends DatedAmount {
  /**
   * Business day the entry belongs to (payment_request_journals.origin_day): an accrual of a closed or locked
   * month is dated on the approval day, after the journals of newer receipts. Absent = the journal's own day.
   */
  originDay?: string;
}

interface Span {
  day: string | null;
  from: Decimal;
  to: Decimal;
}

/** The amounts laid end to end, oldest origin first, undated ones last. */
function spans(rows: readonly BookedAmount[]): Span[] {
  const originOf = (r: BookedAmount): string => r.originDay ?? r.day ?? '~';
  const sorted = [...rows].sort((a, b) => originOf(a).localeCompare(originOf(b)));
  return sorted.reduce<Span[]>((out, { day, amount }) => {
    const from = out[out.length - 1]?.to ?? ZERO;
    return [...out, { day, from, to: from.add(amount) }];
  }, []);
}

const overlap = (a: Span, b: Span): Decimal =>
  Prisma.Decimal.max(ZERO, Prisma.Decimal.min(a.to, b.to).sub(Prisma.Decimal.max(a.from, b.from)));

/**
 * What was spent in the year but is not booked in it, with the first such expense day; null when all of
 * it is. `booked` holds the expense journals of the same request. They are written per receipt day or expense
 * month (expensePeriods.ts), so the oldest expense is the one in the journal with the oldest origin day.
 */
export function bookedOutsideYear(
  spent: readonly DatedAmount[], booked: readonly BookedAmount[], fy: Pick<CloseCheckYear, 'startDay' | 'endDay'>,
): { amount: Decimal; firstDay: string } | null {
  const inYear = (s: Span): s is Span & { day: string } => s.day !== null && s.day >= fy.startDay && s.day <= fy.endDay;
  const journals = spans(booked).filter(inYear);
  const missing = spans(spent).filter(inYear)
    .map((line) => ({ day: line.day, amount: journals.reduce((left, j) => left.sub(overlap(line, j)), line.to.sub(line.from)) }))
    .filter((line) => line.amount.gt(0));
  if (missing.length === 0) return null;
  return { amount: missing.reduce((sum, m) => sum.add(m.amount), ZERO), firstDay: missing[0]!.day };
}

export interface ExpenseCutoffRow {
  requestId: string;
  number: string;
  payeeName: string;
  firstDay: string;
  amount: Decimal;
}

const JOURNAL = { select: { id: true, date: true, status: true, items: { select: { accountId: true, debit: true } } } } as const;
const LINE = { select: { amount: true, expenseDate: true, expenseAccountId: true } } as const;

/** Submitted reimbursements and paid advances with an expense dated in the year that the year does not book; oldest expense first. */
export async function findExpenseCutoff(tx: Tx, fy: CloseCheckYear): Promise<ExpenseCutoffRow[]> {
  const dated = { some: { expenseDate: { gte: fy.gte, lt: fy.lt } } };
  const requests = await tx.paymentRequest.findMany({
    where: { OR: [
      { type: { kind: 'REIMBURSEMENT' satisfies PrKind }, status: { notIn: [...UNCLAIMED] }, lines: dated },
      { status: 'PAID' satisfies PrStatus, settlementLines: dated },
    ] },
    select: {
      id: true, number: true, payeeName: true, lines: LINE, settlementLines: LINE,
      journalEntry: JOURNAL, settlementJournal: JOURNAL, journals: { select: { originDay: true, journalEntry: JOURNAL } },
    },
  });
  return requests.flatMap((r): ExpenseCutoffRow[] => {
    // An advance is spent as its settlement says; the lines of the request are only the plan.
    const lines = r.settlementLines.length > 0 ? r.settlementLines : r.lines;
    const accounts = new Set(lines.map((l) => l.expenseAccountId));
    const origins = new Map(r.journals.map((j) => [j.journalEntry.id, businessDay(j.originDay)]));
    const journals = [r.journalEntry, r.settlementJournal, ...r.journals.map((j) => j.journalEntry)]
      .flatMap((j) => (j && j.status !== 'Cancelled' ? [[j.id, j] as const] : []));
    const booked = [...new Map(journals).values()].map((j) => ({
      day: businessDayOf(j.date),
      originDay: origins.get(j.id),
      amount: j.items.filter((i) => accounts.has(i.accountId)).reduce((sum, i) => sum.add(i.debit), ZERO),
    }));
    const outside = bookedOutsideYear(lines.map((l) => ({ day: l.expenseDate && businessDayOf(l.expenseDate), amount: l.amount })), booked, fy);
    return outside ? [{ requestId: r.id, number: r.number, payeeName: r.payeeName, ...outside }] : [];
  }).sort((a, b) => a.firstDay.localeCompare(b.firstDay) || a.number.localeCompare(b.number));
}
