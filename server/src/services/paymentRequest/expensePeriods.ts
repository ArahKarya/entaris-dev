// Groups the lines of an advance settlement by the month the money was spent and works out which
// journal takes each part (plan step 10 §2.7); planAccrualPeriods does it for an approved reimbursement. Pure: amounts and origin days only. The accounts are
// filled in by paymentRequestSettlementRules.ts; a locked or closed period moves the journal later,
// in services/ledger/postingDay.ts.
//
//   Expense month                              Expense dated         Credit
//   the settlement's month                     settlement date       advance, the overspend to cash
//   earlier, ends on/after the advance's day   end of that month     advance
//   ends before the advance was paid:
//     reimbursement payable mapped             end of that month     payable, cleared by the advance on its day
//     not mapped                               advance payment day   advance (late)
//
// The advance covers the oldest month first. What an earlier month spent beyond it is owed to the
// employee (payable, paid out on the settlement date), or, without that account, expensed on the
// settlement date (late). The advance account is therefore never credited before it was debited.
// That split never cuts a fixed asset line: an asset is linked to the one journal that carries its cost
// (services/assets/fixedAssetAcquisition.ts). One the advance does not cover whole waits for the
// settlement date, and the part of the advance it left unused is credited there.

import Decimal from 'decimal.js';
import { businessMonthRange } from '../../utils/businessDate';

export interface PeriodExpenseLine {
  description: string;
  amount: Decimal.Value;
  expenseAccountId: string | null;
  /** Business day (YYYY-MM-DD) the money was spent; null (requests older than the rule) = the settlement date. */
  expenseDay?: string | null;
  /** The account is mapped to FIXED_ASSET: the line stays in one journal. */
  isFixedAsset?: boolean;
}

export interface PeriodPlanInput {
  lines: readonly PeriodExpenseLine[];
  advance: Decimal;
  /** Day the advance was paid. */
  paymentDay: string;
  settlementDay: string;
  /** The reimbursement payable role is mapped. */
  payableMapped: boolean;
}

/** The amounts of one journal, before accounts. */
export interface PeriodAmounts {
  /** Debit. */
  expenses: readonly PeriodExpenseLine[];
  /** Credit advance: money spent from it. */
  advanceSpent: Decimal;
  /** Debit cash, credit advance: the remainder handed back. */
  advanceReturned: Decimal;
  /** Credit payable: spent out of the employee's own pocket. */
  payableRaised: Decimal;
  /** Debit payable. */
  payableCleared: Decimal;
  /** Credit cash: the overspend paid out. */
  cashPaid: Decimal;
}

export interface PeriodPosting extends PeriodAmounts {
  /** Business day the entry belongs to. */
  originDay: string;
}

/** Expenses booked after their own month because the reimbursement payable role is not mapped. */
export interface LateExpense {
  /** YYYY-MM the money was spent. */
  month: string;
  bookedDay: string;
  months: number;
}

export interface PeriodPlan {
  /** Oldest origin day first, one per day. */
  postings: PeriodPosting[];
  late: LateExpense[];
}

const ZERO = new Decimal(0);
const EMPTY: PeriodAmounts = {
  expenses: [], advanceSpent: ZERO, advanceReturned: ZERO, payableRaised: ZERO, payableCleared: ZERO, cashPaid: ZERO,
};

type Part = { originDay: string } & Partial<PeriodAmounts>;

const monthOf = (day: string): string => day.slice(0, 7);

function lastDayOf(month: string): string {
  const [year, month1] = month.split('-').map(Number);
  return businessMonthRange(year, month1).lastDay;
}

function monthsBetween(from: string, to: string): number {
  const [fromYear, fromMonth] = from.split('-').map(Number);
  const [toYear, toMonth] = to.split('-').map(Number);
  return (toYear - fromYear) * 12 + toMonth - fromMonth;
}

const totalOf = (lines: readonly PeriodExpenseLine[]): Decimal => lines.reduce((sum, l) => sum.plus(l.amount), ZERO);

/**
 * What `amount` covers of the lines, and the rest. Fixed asset lines come first and only whole; then the
 * others in their order, the one on the boundary split. `covered` adds up to less than `amount` when an
 * asset line does not fit and the other lines do not use it up.
 */
function splitLines(lines: readonly PeriodExpenseLine[], amount: Decimal): { covered: PeriodExpenseLine[]; rest: PeriodExpenseLine[] } {
  let left = amount;
  const covered: PeriodExpenseLine[] = [];
  const rest: PeriodExpenseLine[] = [];
  for (const line of [...lines.filter((l) => l.isFixedAsset), ...lines.filter((l) => !l.isFixedAsset)]) {
    const take = line.isFixedAsset && left.lt(line.amount) ? ZERO : Decimal.min(left, line.amount);
    const over = new Decimal(line.amount).minus(take);
    if (take.gt(0)) covered.push({ ...line, amount: take });
    if (over.gt(0)) rest.push({ ...line, amount: over });
    left = left.minus(take);
  }
  return { covered, rest };
}

interface MonthGroup {
  month: string;
  lines: readonly PeriodExpenseLine[];
  /** Taken from the advance. */
  covered: Decimal;
  /** Beyond the advance. */
  over: Decimal;
}

/** Lines per month, oldest first, with the advance spread over them. A day after the settlement counts as its month (the caller refuses it). */
function monthGroups(input: PeriodPlanInput): { groups: MonthGroup[]; unspent: Decimal } {
  const settlementMonth = monthOf(input.settlementDay);
  const byMonth = new Map<string, PeriodExpenseLine[]>();
  for (const line of input.lines) {
    const own = monthOf(line.expenseDay ?? input.settlementDay);
    const month = own < settlementMonth ? own : settlementMonth;
    byMonth.set(month, [...(byMonth.get(month) ?? []), line]);
  }
  let unspent = input.advance;
  const groups = [...byMonth.keys()].sort().map((month): MonthGroup => {
    const lines = byMonth.get(month) ?? [];
    const total = totalOf(lines);
    const covered = Decimal.min(unspent, total);
    unspent = unspent.minus(covered);
    return { month, lines, covered, over: total.minus(covered) };
  });
  return { groups, unspent };
}

function partsOf(group: MonthGroup, input: PeriodPlanInput): { parts: Part[]; late: LateExpense[] } {
  const { month, lines, covered, over } = group;
  const { paymentDay, settlementDay, payableMapped } = input;
  if (month === monthOf(settlementDay)) {
    return { parts: [{ originDay: settlementDay, expenses: lines, advanceSpent: covered, cashPaid: over }], late: [] };
  }
  const monthEnd = lastDayOf(month);
  const advancePaid = monthEnd >= paymentDay;
  if (payableMapped) {
    const settled: Part = { originDay: settlementDay, payableCleared: over, cashPaid: over };
    const parts: Part[] = advancePaid
      ? [{ originDay: monthEnd, expenses: lines, advanceSpent: covered, payableRaised: over }, settled]
      : [
        { originDay: monthEnd, expenses: lines, payableRaised: covered.plus(over) },
        { originDay: paymentDay, payableCleared: covered, advanceSpent: covered },
        settled,
      ];
    return { parts, late: [] };
  }
  const split = splitLines(lines, covered);
  const early = totalOf(split.covered);
  const held = covered.minus(early);
  const coveredDay = advancePaid ? monthEnd : paymentDay;
  const late = (bookedDay: string, amount: Decimal): LateExpense[] => {
    const months = monthsBetween(month, monthOf(bookedDay));
    return amount.gt(0) && months > 0 ? [{ month, bookedDay, months }] : [];
  };
  return {
    parts: [
      { originDay: coveredDay, expenses: split.covered, advanceSpent: early },
      { originDay: settlementDay, expenses: split.rest, advanceSpent: held, cashPaid: over },
    ],
    late: [...late(coveredDay, early), ...late(settlementDay, held.plus(over))],
  };
}

const addAmounts = (a: PeriodAmounts, b: Partial<PeriodAmounts>): PeriodAmounts => ({
  expenses: [...a.expenses, ...(b.expenses ?? [])],
  advanceSpent: a.advanceSpent.plus(b.advanceSpent ?? 0),
  advanceReturned: a.advanceReturned.plus(b.advanceReturned ?? 0),
  payableRaised: a.payableRaised.plus(b.payableRaised ?? 0),
  payableCleared: a.payableCleared.plus(b.payableCleared ?? 0),
  cashPaid: a.cashPaid.plus(b.cashPaid ?? 0),
});

const hasAmount = (p: PeriodAmounts): boolean =>
  p.expenses.length > 0 || [p.advanceSpent, p.advanceReturned, p.payableRaised, p.payableCleared, p.cashPaid].some((a) => a.gt(0));

/**
 * The journals of a reimbursement approved on `approvalDay`: the expenses of each month on its last day,
 * those of the approval's own month on the approval day. All of it is owed to the requester until paid.
 */
export function planAccrualPeriods(lines: readonly PeriodExpenseLine[], approvalDay: string): PeriodPosting[] {
  const { groups } = monthGroups({ lines, advance: ZERO, paymentDay: approvalDay, settlementDay: approvalDay, payableMapped: true });
  return groups.map((g) => ({
    ...EMPTY,
    originDay: g.month === monthOf(approvalDay) ? approvalDay : lastDayOf(g.month),
    expenses: g.lines,
    payableRaised: g.over,
  }));
}

/** The journals of a settlement. Every posting balances, and together they credit the advance in full. */
export function planExpensePeriods(input: PeriodPlanInput): PeriodPlan {
  const { groups, unspent } = monthGroups(input);
  const planned = groups.map((g) => partsOf(g, input));
  const parts: Part[] = [...planned.flatMap((p) => p.parts), { originDay: input.settlementDay, advanceReturned: unspent }];
  const byDay = new Map<string, PeriodAmounts>();
  for (const { originDay, ...amounts } of parts) byDay.set(originDay, addAmounts(byDay.get(originDay) ?? EMPTY, amounts));
  const postings = [...byDay.keys()]
    .sort()
    .map((originDay): PeriodPosting => ({ originDay, ...(byDay.get(originDay) ?? EMPTY) }))
    .filter(hasAmount);
  return { postings, late: planned.flatMap((p) => p.late) };
}
