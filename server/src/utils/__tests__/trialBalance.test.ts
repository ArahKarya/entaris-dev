import { describe, it, expect } from 'vitest';
import { buildTrialBalance, buildTrialBalanceReport, TrialBalanceAccount } from '../trialBalance';
import { sumMoney } from '../moneySum';

const acc = (id: string, accountNumber: string, rootType: string): TrialBalanceAccount => ({
  id, accountNumber, name: id, accountType: rootType, rootType,
});

describe('buildTrialBalance', () => {
  const accounts = [
    acc('cash', '1.1.1', 'ASSET'),
    acc('inv', '1.4.0', 'ASSET'),
    acc('sales', '4.1', 'REVENUE'),
    acc('cogsGroup', '5', 'EXPENSE'), // group account with legacy direct postings
    acc('unused', '6.1', 'EXPENSE'),
  ];
  const sums = [
    { accountId: 'cash', debit: 1000, credit: 0 },
    { accountId: 'sales', debit: 0, credit: 1000 },
    { accountId: 'cogsGroup', debit: 600, credit: 0 },
    { accountId: 'inv', debit: 0, credit: 600 },
  ];

  it('includes group accounts that have direct postings', () => {
    const rows = buildTrialBalance(accounts, sums);
    expect(rows.find((r) => r.id === 'cogsGroup')).toMatchObject({ debit: 600, credit: 0, balance: 600 });
  });

  it('keeps totals balanced', () => {
    const rows = buildTrialBalance(accounts, sums);
    const dr = rows.reduce((t, r) => t + r.debit, 0);
    const cr = rows.reduce((t, r) => t + r.credit, 0);
    expect(dr).toBe(cr);
  });

  it('omits accounts without postings, sorts by number and keeps the row shape', () => {
    const rows = buildTrialBalance(accounts, sums);
    expect(rows.map((r) => r.accountNumber)).toEqual(['1.1.1', '1.4.0', '4.1', '5']);
    expect(Object.keys(rows[0]).sort()).toEqual([
      'accountNumber', 'accountType', 'balance', 'closingBalance', 'closingCredit', 'closingDebit', 'credit', 'debit', 'id',
      'name', 'openingBalance', 'openingCredit', 'openingDebit', 'rootType',
    ]);
  });
});

describe('buildTrialBalanceReport: opening, movement, closing (E2-R17, G-45, G-69)', () => {
  const JT = 1_000_000;
  const accounts: TrialBalanceAccount[] = [
    { ...acc('cash', '1.1.1', 'ASSET'), isGroup: false, isActive: true },
    { ...acc('capital', '3.1', 'EQUITY'), isGroup: false, isActive: true },
    { ...acc('sales', '4.1', 'REVENUE'), isGroup: false, isActive: true },
    { ...acc('cogsGroup', '5', 'EXPENSE'), isGroup: true, isActive: true },
    { ...acc('oldExpense', '6.9', 'EXPENSE'), isGroup: false, isActive: false },
    { ...acc('closedOut', '6.1', 'EXPENSE'), isGroup: false, isActive: true },
  ];
  // Kas opening 500 jt; March DR 100 jt (sales) and CR 90 jt (30 jt COGS on group 5, 60 jt old expense).
  const sums = [
    { accountId: 'cash', openingDebit: 500 * JT, openingCredit: 0, debit: 100 * JT, credit: 90 * JT },
    { accountId: 'capital', openingDebit: 0, openingCredit: 500 * JT, debit: 0, credit: 0 },
    { accountId: 'sales', debit: 0, credit: 100 * JT },
    { accountId: 'cogsGroup', debit: 30 * JT, credit: 0 },
    { accountId: 'oldExpense', debit: 60 * JT, credit: 0 },
    // Net zero before the period and no movement: nothing to show.
    { accountId: 'closedOut', openingDebit: 5 * JT, openingCredit: 5 * JT, debit: 0, credit: 0 },
  ];

  it('gives Kas opening debit 500 jt, March DR 100 / CR 90, closing debit 510 jt (E2-R17 acceptance)', () => {
    const { rows } = buildTrialBalanceReport(accounts, sums);
    expect(rows.find((r) => r.id === 'cash')).toMatchObject({
      openingDebit: 500 * JT, openingCredit: 0, openingBalance: 500 * JT,
      debit: 100 * JT, credit: 90 * JT, balance: 10 * JT,
      closingDebit: 510 * JT, closingCredit: 0, closingBalance: 510 * JT,
    });
    expect(rows.find((r) => r.id === 'capital')).toMatchObject({
      openingDebit: 0, openingCredit: 500 * JT, openingBalance: 500 * JT, closingCredit: 500 * JT, closingBalance: 500 * JT, balance: 0,
    });
  });

  it('lists group and inactive accounts with postings, flagged, and omits all-zero rows', () => {
    const { rows } = buildTrialBalanceReport(accounts, sums);
    expect(rows.map((r) => r.id)).toEqual(['cash', 'capital', 'sales', 'cogsGroup', 'oldExpense']);
    expect(rows.find((r) => r.id === 'cogsGroup')).toMatchObject({ isGroup: true, closingDebit: 30 * JT });
    expect(rows.find((r) => r.id === 'oldExpense')).toMatchObject({ isActive: false, closingDebit: 60 * JT });
  });

  it('totals every column over all rows and reports balanced', () => {
    const report = buildTrialBalanceReport(accounts, sums);
    expect(report.totals).toEqual({
      openingDebit: 500 * JT, openingCredit: 500 * JT,
      debit: 190 * JT, credit: 190 * JT,
      closingDebit: 600 * JT, closingCredit: 600 * JT,
    });
    expect(report.balanced).toBe(true);
  });

  it('reports unbalanced when any column pair differs', () => {
    const report = buildTrialBalanceReport(accounts, sums.filter((s) => s.accountId !== 'capital'));
    expect(report.totals.openingDebit).toBe(500 * JT);
    expect(report.totals.openingCredit).toBe(0);
    expect(report.balanced).toBe(false);
  });

  it('puts a credit-side opening of an asset in the credit column and signs its balance negative', () => {
    const { rows } = buildTrialBalanceReport(
      [acc('bank', '1.1.2', 'ASSET')],
      [{ accountId: 'bank', openingDebit: '10.00', openingCredit: '10.30', debit: '0.10', credit: '0' }],
    );
    expect(rows[0]).toMatchObject({ openingDebit: 0, openingCredit: 0.3, openingBalance: -0.3, closingCredit: 0.2, closingBalance: -0.2 });
  });

  it('sums the totals exactly in Decimal', () => {
    const report = buildTrialBalanceReport(
      [acc('a', '1', 'ASSET'), acc('b', '2', 'ASSET'), acc('c', '3', 'EQUITY')],
      [{ accountId: 'a', debit: '0.10', credit: 0 }, { accountId: 'b', debit: '0.20', credit: 0 }, { accountId: 'c', debit: 0, credit: '0.30' }],
    );
    expect(report.totals.debit).toBe(0.3);
    expect(report.balanced).toBe(true);
  });
});

describe('exact decimal totals', () => {
  it('sums 0.1 + 0.2 to 0.3', () => {
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney(['0.1', '0.2', '0.3'])).toBe(0.6);
  });

  it('keeps a trial balance row exact when sums arrive as Decimal strings', () => {
    const rows = buildTrialBalance(
      [acc('cash', '1.1.1', 'ASSET')],
      [{ accountId: 'cash', debit: '0.30', credit: '0.10' }],
    );
    expect(rows[0]).toMatchObject({ debit: 0.3, credit: 0.1, balance: 0.2 });
  });
});
