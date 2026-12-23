import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { planAccrualPeriods, planExpensePeriods, type PeriodPlan, type PeriodPosting } from '../expensePeriods';

const JT = 1_000_000;

/** `spent`: [day or null, amount in millions, account]. */
function plan(spent: Array<[string | null, number, string?]>, over: { paid: string; settled: string; advance?: number; mapped?: boolean }): PeriodPlan {
  return planExpensePeriods({
    lines: spent.map(([expenseDay, amount, expenseAccountId = 'x']) => ({ description: 'L', amount: amount * JT, expenseAccountId, expenseDay })),
    advance: new Decimal((over.advance ?? 5) * JT),
    paymentDay: over.paid,
    settlementDay: over.settled,
    payableMapped: over.mapped ?? true,
  });
}

const jt = (d: Decimal) => d.div(JT).toNumber();
/** Non-zero amounts of a posting, in millions. */
const brief = (p: PeriodPosting) => Object.fromEntries([
  ['day', p.originDay],
  ...([
    ['expense', p.expenses.reduce((s, l) => s.plus(l.amount), new Decimal(0))],
    ['spent', p.advanceSpent], ['returned', p.advanceReturned], ['raised', p.payableRaised], ['cleared', p.payableCleared], ['cash', p.cashPaid],
  ] as Array<[string, Decimal]>).filter(([, v]) => !v.isZero()).map(([k, v]) => [k, jt(v)]),
]);

/** Every posting balances, the advance is credited in full, and neither account is ever overdrawn. */
function assertSound({ postings }: PeriodPlan, paid: string, advance = 5) {
  let credited = new Decimal(0);
  let payable = new Decimal(0);
  for (const p of postings) {
    const debit = p.expenses.reduce((s, l) => s.plus(l.amount), new Decimal(0)).plus(p.advanceReturned).plus(p.payableCleared);
    const credit = p.advanceSpent.plus(p.advanceReturned).plus(p.payableRaised).plus(p.cashPaid);
    expect(debit.toFixed(2)).toBe(credit.toFixed(2));
    const fromAdvance = p.advanceSpent.plus(p.advanceReturned);
    if (fromAdvance.gt(0)) expect(p.originDay >= paid).toBe(true);
    credited = credited.plus(fromAdvance);
    payable = payable.plus(p.payableRaised).minus(p.payableCleared);
    expect(payable.gte(0)).toBe(true);
  }
  expect(jt(credited)).toBe(advance);
  expect(payable.isZero()).toBe(true);
}

describe('planExpensePeriods', () => {
  it('one journal on the settlement date when everything was spent in its month', () => {
    const p = plan([['2026-03-06', 3], ['2026-03-10', 1]], { paid: '2026-03-05', settled: '2026-03-20' });
    expect(p.postings.map(brief)).toEqual([{ day: '2026-03-20', expense: 4, spent: 4, returned: 1 }]);
    expect(p.late).toEqual([]);
    assertSound(p, '2026-03-05');
  });

  it('a line without a date counts on the settlement date', () => {
    const p = plan([[null, 5]], { paid: '2026-02-10', settled: '2026-03-20', mapped: false });
    expect(p.postings.map(brief)).toEqual([{ day: '2026-03-20', expense: 5, spent: 5 }]);
    expect(p.late).toEqual([]);
  });

  it('an earlier month is expensed at its end; the remainder comes back on the settlement date', () => {
    const p = plan([['2025-12-22', 3], ['2026-01-03', 1]], { paid: '2025-12-20', settled: '2026-01-10' });
    expect(p.postings.map(brief)).toEqual([
      { day: '2025-12-31', expense: 3, spent: 3 },
      { day: '2026-01-10', expense: 1, spent: 1, returned: 1 },
    ]);
    assertSound(p, '2025-12-20');
  });

  it('spent before the advance was paid: through the payable, cleared on the payment day', () => {
    const p = plan([['2025-12-28', 5]], { paid: '2026-01-05', settled: '2026-01-10' });
    expect(p.postings.map(brief)).toEqual([
      { day: '2025-12-31', expense: 5, raised: 5 },
      { day: '2026-01-05', cleared: 5, spent: 5 },
    ]);
    expect(p.late).toEqual([]);
    assertSound(p, '2026-01-05');
  });

  it('the same without the payable role: expensed on the payment day, reported as late', () => {
    const p = plan([['2025-11-28', 2], ['2025-12-28', 3]], { paid: '2026-01-05', settled: '2026-01-10', mapped: false });
    expect(p.postings.map(brief)).toEqual([{ day: '2026-01-05', expense: 5, spent: 5 }]);
    expect(p.late).toEqual([{ month: '2025-11', bookedDay: '2026-01-05', months: 2 }, { month: '2025-12', bookedDay: '2026-01-05', months: 1 }]);
    assertSound(p, '2026-01-05');
  });

  it('overspent in an earlier month: the excess is owed at its end and paid on the settlement date', () => {
    const p = plan([['2026-02-14', 6]], { paid: '2026-02-10', settled: '2026-03-20' });
    expect(p.postings.map(brief)).toEqual([
      { day: '2026-02-28', expense: 6, spent: 5, raised: 1 },
      { day: '2026-03-20', cleared: 1, cash: 1 },
    ]);
    assertSound(p, '2026-02-10');
  });

  it('the same without the payable role: the excess is expensed on the settlement date, the line split', () => {
    const p = plan([['2026-02-14', 4, 'a'], ['2026-02-15', 2, 'b']], { paid: '2026-02-10', settled: '2026-03-20', mapped: false });
    expect(p.postings.map(brief)).toEqual([
      { day: '2026-02-28', expense: 5, spent: 5 },
      { day: '2026-03-20', expense: 1, cash: 1 },
    ]);
    expect(p.postings.map((x) => x.expenses.map((l) => [l.expenseAccountId, jt(new Decimal(l.amount))]))).toEqual([[['a', 4], ['b', 1]], [['b', 1]]]);
    expect(p.late).toEqual([{ month: '2026-02', bookedDay: '2026-03-20', months: 1 }]);
    assertSound(p, '2026-02-10');
  });

  it('the advance covers the oldest month first, whatever the line order', () => {
    const p = plan([['2026-03-02', 2], ['2025-12-28', 2], ['2026-02-14', 3]], { paid: '2026-01-31', settled: '2026-03-20' });
    expect(p.postings.map(brief)).toEqual([
      { day: '2025-12-31', expense: 2, raised: 2 },
      { day: '2026-01-31', cleared: 2, spent: 2 },
      { day: '2026-02-28', expense: 3, spent: 3 },
      { day: '2026-03-20', expense: 2, cash: 2 },
    ]);
    assertSound(p, '2026-01-31');
  });

  it('parts that fall on one day share a journal', () => {
    // Paid on the last day of a month: November clears there while December is expensed there.
    const monthEnd = plan([['2025-11-28', 2], ['2025-12-28', 4]], { paid: '2025-12-31', settled: '2026-01-10' });
    expect(monthEnd.postings.map(brief)).toEqual([
      { day: '2025-11-30', expense: 2, raised: 2 },
      { day: '2025-12-31', expense: 4, spent: 5, raised: 1, cleared: 2 },
      { day: '2026-01-10', cleared: 1, cash: 1 },
    ]);
    assertSound(monthEnd, '2025-12-31');
    const sameDay = plan([['2025-12-28', 4]], { paid: '2026-01-05', settled: '2026-01-05' });
    expect(sameDay.postings.map(brief)).toEqual([
      { day: '2025-12-31', expense: 4, raised: 4 },
      { day: '2026-01-05', spent: 4, cleared: 4, returned: 1 },
    ]);
    assertSound(sameDay, '2026-01-05');
  });

  it('keeps cents exact when a line is split', () => {
    const p = planExpensePeriods({
      lines: [{ description: 'L', amount: '0.30', expenseAccountId: 'x', expenseDay: '2026-02-14' }],
      advance: new Decimal('0.10'), paymentDay: '2026-02-01', settlementDay: '2026-03-01', payableMapped: false,
    });
    expect(p.postings.map((x) => x.expenses.map((l) => new Decimal(l.amount).toFixed(2)))).toEqual([['0.10'], ['0.20']]);
  });
});

describe('a fixed asset line without the payable role (10.P1b x 10.A4a)', () => {
  /** Advance 100 jt paid 5 January, settled 10 February; [amount in millions, account, fixed asset]. */
  const spend = (lines: Array<[number, string, boolean]>, paid = '2026-01-05') => planExpensePeriods({
    lines: lines.map(([amount, expenseAccountId, isFixedAsset]) => ({ description: 'L', amount: amount * JT, expenseAccountId, isFixedAsset, expenseDay: '2026-01-20' })),
    advance: new Decimal(100 * JT), paymentDay: paid, settlementDay: '2026-02-10', payableMapped: false,
  });
  const perAccount = (p: PeriodPlan) => p.postings.map((x) => [x.originDay, ...x.expenses.map((l) => [l.expenseAccountId, jt(new Decimal(l.amount))])]);

  it('dearer than the advance: whole on the settlement date, with all of the advance', () => {
    const p = spend([[120, 'machine', true]]);
    expect(p.postings.map(brief)).toEqual([{ day: '2026-02-10', expense: 120, spent: 100, cash: 20 }]);
    expect(p.late).toEqual([{ month: '2026-01', bookedDay: '2026-02-10', months: 1 }]);
    assertSound(p, '2026-01-05', 100);
  });

  it('within the advance: whole at the end of its month, another expense is split instead', () => {
    const p = spend([[50, 'cost', false], [70, 'machine', true]]);
    expect(perAccount(p)).toEqual([['2026-01-31', ['machine', 70], ['cost', 30]], ['2026-02-10', ['cost', 20]]]);
    expect(p.postings.map(brief)).toEqual([{ day: '2026-01-31', expense: 100, spent: 100 }, { day: '2026-02-10', expense: 20, cash: 20 }]);
    assertSound(p, '2026-01-05', 100);
  });

  it('two assets of which one fits: the other waits, and what is left of the advance is credited with it', () => {
    const p = spend([[60, 'a', true], [60, 'b', true]]);
    expect(perAccount(p)).toEqual([['2026-01-31', ['a', 60]], ['2026-02-10', ['b', 60]]]);
    expect(p.postings.map(brief)).toEqual([{ day: '2026-01-31', expense: 60, spent: 60 }, { day: '2026-02-10', expense: 60, spent: 40, cash: 20 }]);
    assertSound(p, '2026-01-05', 100);
  });
});

describe('planAccrualPeriods', () => {
  const accrual = (spent: Array<[string, number]>, approved: string) =>
    planAccrualPeriods(spent.map(([expenseDay, amount]) => ({ description: 'L', amount: amount * JT, expenseAccountId: 'x', expenseDay })), approved).map(brief);

  it('one posting per expense month, oldest first: earlier months on their last day, the approval month on the approval day', () => {
    expect(accrual([['2026-10-04', 1], ['2026-08-31', 2], ['2026-09-25', 3], ['2026-08-01', 4]], '2026-10-10')).toEqual([
      { day: '2026-08-31', expense: 6, raised: 6 }, { day: '2026-09-30', expense: 3, raised: 3 }, { day: '2026-10-10', expense: 1, raised: 1 },
    ]);
  });

  it('over the year end and in February of a leap year', () => {
    expect(accrual([['2027-12-31', 1], ['2028-02-01', 2]], '2028-03-01')).toEqual([{ day: '2027-12-31', expense: 1, raised: 1 }, { day: '2028-02-29', expense: 2, raised: 2 }]);
  });
});
