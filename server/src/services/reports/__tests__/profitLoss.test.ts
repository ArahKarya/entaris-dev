import { describe, expect, it } from 'vitest';
import { Prisma, type RootType } from '@prisma/client';
import { assembleProfitLoss, type PlAccount, type PlLine, type PlNode, type PlSection } from '../profitLoss';
import type { Movement } from '../../ledger/ledgerQueries';

const JT = 1_000_000;

const acc = (
  accountNumber: string,
  rootType: RootType,
  parentNumber: string | null,
  reportGroup: string | null = null,
  isGroup = false,
): PlAccount => ({
  id: `id-${accountNumber}`,
  name: `Akun ${accountNumber}`,
  accountNumber,
  rootType,
  parentId: parentNumber === null ? null : `id-${parentNumber}`,
  reportGroup,
  cashFlowCategory: null,
  isGroup,
});

/** Seed-like chart: pattern values on the groups (and 6.17, 8.1), leaves inherit. */
const CHART: PlAccount[] = [
  acc('1', 'ASSET', null, null, true),
  acc('1.1', 'ASSET', '1', 'CURRENT_ASSET'),
  acc('4', 'REVENUE', null, 'REVENUE', true),
  acc('4.1', 'REVENUE', '4'),
  acc('4.3', 'REVENUE', '4'),
  acc('5', 'EXPENSE', null, 'COGS', true),
  acc('5.11', 'EXPENSE', '5'),
  acc('6', 'EXPENSE', null, 'OPERATING_EXPENSE', true),
  acc('6.1', 'EXPENSE', '6'),
  acc('6.17', 'EXPENSE', '6', 'INCOME_TAX'),
  acc('7', 'REVENUE', null, 'OTHER_INCOME', true),
  acc('7.1', 'REVENUE', '7'),
  acc('8', 'EXPENSE', null, 'OTHER_EXPENSE', true),
  acc('8.1', 'EXPENSE', '8', 'FINANCE_COST'),
  acc('8.2', 'EXPENSE', '8'),
];

const mv = (entries: Record<string, [number | string, number | string]>): Map<string, Movement> =>
  new Map(Object.entries(entries).map(([n, [debit, credit]]) => [
    `id-${n}`,
    { debit: new Prisma.Decimal(debit), credit: new Prisma.Decimal(credit) },
  ]));

const RANGE = { startDate: '2407-01-01', endDate: '2407-12-31' };
const section = (lines: PlLine[], key: string) => lines.find((l): l is PlSection => l.type === 'section' && l.key === key);
const subtotal = (lines: PlLine[], key: string) => lines.find((l) => l.type === 'subtotal' && l.key === key);
const numbers = (nodes: PlNode[]): string[] => nodes.flatMap((n) => [n.accountNumber ?? n.id, ...numbers(n.children)]);

describe('assembleProfitLoss', () => {
  it('47: a group subtotal holds the accounts listed with it when their parent is missing', () => {
    const chart = [...CHART, acc('5.12', 'EXPENSE', null, 'COGS'), acc('6.41', 'EXPENSE', null, 'OPERATING_EXPENSE')];
    const moves = mv({ '5.11': [188, 0], '5.12': [0, 15], '6.1': [41, 0], '6.41': [2, 0], '6.17': [3, 0] });
    const r = assembleProfitLoss(chart, moves, RANGE);
    for (const [key, total] of [['COGS', 173], ['OPERATING_EXPENSE', 43]] as const) {
      const s = section(r.statement, key)!;
      expect(s.total).toBe(total);
      expect(s.accounts.map((a) => a.balance)).toEqual([total]);
    }
    // Income tax keeps its own section; the trees AIRA reads add up the same way.
    expect(section(r.statement, 'INCOME_TAX')!.total).toBe(3);
    expect(r.expense.filter((a) => a.accountNumber !== '8').map((a) => a.balance)).toEqual([173, 46]);
    expect(r.totalExpense).toBe(219);
  });

  it.each([null, '6', '8.2'])('47: the rows add up to the section total with 5.12 under %s', (parent) => {
    const r = assembleProfitLoss([...CHART, acc('5.12', 'EXPENSE', parent, 'COGS')], mv({ '5.11': [188, 0], '5.12': [0, 15], '6.1': [41, 0] }), RANGE);
    for (const l of r.statement) {
      if (l.type === 'section') expect(l.accounts.reduce((sum, a) => sum + a.balance, 0)).toBe(l.total);
    }
    expect(section(r.statement, 'COGS')!.accounts.map((a) => a.balance)).toEqual([173]);
  });

  it('acceptance E2-R22: sales 1 bn, COGS 800 m, operating 100 m, income tax 25 m', () => {
    const r = assembleProfitLoss(CHART, mv({
      '4.1': [0, 1000 * JT],
      '5': [800 * JT, 0],
      '6.1': [100 * JT, 0],
      '6.17': [25 * JT, 0],
    }), RANGE);
    expect(r.summary).toMatchObject({
      revenue: 1000 * JT, cogs: 800 * JT, grossProfit: 200 * JT, operatingExpense: 100 * JT, operatingProfit: 100 * JT,
      otherIncome: 0, otherExpense: 0, financeCost: 0, unclassified: 0, profitBeforeTax: 100 * JT, incomeTax: 25 * JT, netProfit: 75 * JT,
    });
    expect(r.netProfit).toBe(75 * JT);
    expect([r.totalRevenue, r.totalExpense]).toEqual([1000 * JT, 925 * JT]);
    expect(r.statement.map((l) => l.key)).toEqual([
      'REVENUE', 'COGS', 'GROSS_PROFIT', 'OPERATING_EXPENSE', 'OPERATING_PROFIT', 'OTHER_INCOME', 'OTHER_EXPENSE',
      'FINANCE_COST', 'PROFIT_BEFORE_TAX', 'INCOME_TAX', 'NET_PROFIT',
    ]);
    expect(subtotal(r.statement, 'GROSS_PROFIT')).toMatchObject({ label: 'Laba Kotor', amount: 200 * JT });
    expect(subtotal(r.statement, 'NET_PROFIT')).toMatchObject({ label: 'Laba Bersih', amount: 75 * JT });
    expect(r.meta).toEqual({ ...RANGE, unclassified: [] });
  });

  it('places each account by its effective group: 6.17 under tax, not under operating expenses', () => {
    const r = assembleProfitLoss(CHART, mv({ '6.1': [10, 0], '6.17': [3, 0], '8.1': [2, 0], '8.2': [1, 0], '7.1': [0, 4] }), RANGE);
    const opex = section(r.statement, 'OPERATING_EXPENSE')!;
    expect(numbers(opex.accounts)).toEqual(['6', '6.1']);
    expect(opex.accounts[0].balance).toBe(10);
    expect(numbers(section(r.statement, 'INCOME_TAX')!.accounts)).toEqual(['6.17']);
    expect(numbers(section(r.statement, 'FINANCE_COST')!.accounts)).toEqual(['8.1']);
    expect(numbers(section(r.statement, 'OTHER_EXPENSE')!.accounts)).toEqual(['8', '8.2']);
    expect(r.summary).toMatchObject({ otherIncome: 4, otherExpense: 1, financeCost: 2, profitBeforeTax: -9, netProfit: -12 });
    expect(r.netProfit).toBe(-12);
  });

  it('shows a posting on a group account as its own row and keeps money exact', () => {
    const r = assembleProfitLoss(CHART, mv({ '5': ['0.10', 0], '5.11': ['0.20', 0], '4.1': [0, '0.30'] }), RANGE);
    const [cogs] = section(r.statement, 'COGS')!.accounts;
    expect(cogs.balance).toBe(0.3);
    expect(cogs.children.map((c) => [c.kind, c.detail ?? null, c.balance])).toEqual([
      ['account', null, 0.2],
      ['detail', 'groupDirect', 0.1],
    ]);
    expect(section(r.statement, 'COGS')!.total).toBe(0.3);
    expect(r.summary.grossProfit).toBe(0);
  });

  it('folds a group posting into the group in the legacy trees, without a detail row (old shape)', () => {
    const r = assembleProfitLoss(CHART, mv({ '5': ['0.10', 0], '5.11': ['0.20', 0], '4.1': [0, '0.30'] }), RANGE);
    const cogs = r.expense.find((n) => n.accountNumber === '5')!;
    expect(cogs.balance).toBe(0.3);
    expect(cogs.children.map((c) => [c.id, c.kind, c.balance])).toEqual([['id-5.11', 'account', 0.2]]);
    const ids = (nodes: PlNode[]): string[] => nodes.flatMap((n) => [n.id, ...ids(n.children)]);
    expect([...ids(r.revenue), ...ids(r.expense)].filter((id) => id.endsWith(':direct'))).toEqual([]);
    expect(r.totalExpense).toBe(0.3);
  });

  it('puts revenue and expense accounts without a group in unclassified sections that still count', () => {
    const chart = [...CHART, acc('9.1', 'EXPENSE', null), acc('9.2', 'REVENUE', null), acc('9.3', 'EXPENSE', null)];
    const r = assembleProfitLoss(chart, mv({ '4.1': [0, 100], '9.1': [30, 0], '9.2': [0, 5] }), RANGE);
    expect(section(r.statement, 'UNCLASSIFIED_EXPENSE')).toMatchObject({ label: 'Beban Belum Diklasifikasi', effect: 'SUBTRACT', total: 30 });
    expect(section(r.statement, 'UNCLASSIFIED_REVENUE')).toMatchObject({ effect: 'ADD', total: 5 });
    expect(r.summary).toMatchObject({ unclassified: -25, profitBeforeTax: 75, netProfit: 75 });
    expect(r.netProfit).toBe(75);
    expect(r.meta.unclassified.map((u) => [u.accountNumber, u.rootType, u.balance])).toEqual([
      ['9.1', 'EXPENSE', 30],
      ['9.2', 'REVENUE', 5],
    ]);
  });

  it('leaves the unclassified sections out when nothing moved on them', () => {
    const chart = [...CHART, acc('9.1', 'EXPENSE', null)];
    const r = assembleProfitLoss(chart, mv({ '4.1': [0, 100] }), RANGE);
    expect(r.statement.some((l) => l.key.startsWith('UNCLASSIFIED'))).toBe(false);
    expect(r.meta.unclassified).toEqual([]);
  });

  it('keeps the legacy trees per root type; an account under another root type starts its own tree', () => {
    const chart = [...CHART, acc('4.9', 'EXPENSE', '4', 'OPERATING_EXPENSE')];
    const r = assembleProfitLoss(chart, mv({ '4.1': [0, 50], '4.9': [7, 0], '6.17': [3, 0] }), RANGE);
    expect(numbers(r.revenue)).toEqual(['4', '4.1', '7']);
    expect(r.revenue[0].balance).toBe(50);
    expect(numbers(r.expense)).toEqual(['4.9', '5', '6', '6.17', '8']);
    expect([r.totalRevenue, r.totalExpense, r.netProfit]).toEqual([50, 10, 40]);
    expect(r.summary.netProfit).toBe(40);
  });
});
