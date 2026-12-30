import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type { RootType } from '@prisma/client';
import {
  CASH_FLOW_CATEGORIES,
  cashFlowCategoryFits,
  PATTERN_FALLBACK_NUMBERS,
  REPORT_GROUPS,
  REPORT_GROUPS_BY_ROOT_TYPE,
  reportGroupFits,
  resolveReportAttributes,
  SEED_PATTERN,
  type AttributeAccount,
} from '../reportAttributes';
import { CashFlowCategoryEnum, ReportGroupEnum } from '../../../utils/schemas';

// prisma/ sits outside tsconfig rootDir (src), so the seed's copy is loaded at runtime.
const SEED_PATTERN_PATH = path.join(__dirname, '../../../../prisma/seedReportPattern.ts');

const acc = (
  accountNumber: string,
  rootType: RootType,
  parentNumber: string | null,
  reportGroup: string | null = null,
  cashFlowCategory: string | null = null,
): AttributeAccount => ({
  id: `id-${accountNumber}`,
  accountNumber,
  rootType,
  parentId: parentNumber === null ? null : `id-${parentNumber}`,
  reportGroup,
  cashFlowCategory,
});

const resolve = (accounts: AttributeAccount[], number: string) => resolveReportAttributes(accounts).get(`id-${number}`)!;

describe('fit with the root type', () => {
  it('splits every report group over exactly one root type', () => {
    const all = Object.values(REPORT_GROUPS_BY_ROOT_TYPE).flat();
    expect([...all].sort()).toEqual([...REPORT_GROUPS].sort());
  });

  it.each([
    ['ASSET', 'NON_CURRENT_ASSET', true],
    ['REVENUE', 'OTHER_INCOME', true],
    ['REVENUE', 'COGS', false],
    ['EXPENSE', 'INCOME_TAX', true],
    ['EQUITY', 'CURRENT_LIABILITY', false],
    ['EXPENSE', 'SOMETHING', false],
  ] as const)('%s + %s -> %s', (root, group, ok) => {
    expect(reportGroupFits(root, group)).toBe(ok);
  });

  it('allows CASH on assets only', () => {
    expect(cashFlowCategoryFits('ASSET', 'CASH')).toBe(true);
    expect(cashFlowCategoryFits('LIABILITY', 'CASH')).toBe(false);
    expect(cashFlowCategoryFits('LIABILITY', 'FINANCING')).toBe(true);
    expect(cashFlowCategoryFits('EXPENSE', 'NON_CASH')).toBe(true);
  });
});

describe('resolveReportAttributes', () => {
  const chart = [
    acc('1', 'ASSET', null),
    acc('1.6', 'ASSET', '1', 'NON_CURRENT_ASSET', 'INVESTING'),
    acc('1.6.1', 'ASSET', '1.6'),
    acc('1.6.1.1', 'ASSET', '1.6.1', null, 'NON_CASH'),
    acc('6', 'EXPENSE', null, 'OPERATING_EXPENSE', 'OPERATING'),
    acc('6.17', 'EXPENSE', '6', 'INCOME_TAX'),
    acc('6.17.1', 'EXPENSE', '6.17'),
  ];

  it('uses the own value', () => {
    expect(resolve(chart, '1.6').reportGroup).toEqual({ value: 'NON_CURRENT_ASSET', source: 'OWN', from: '1.6' });
  });

  it('inherits from the nearest ancestor that has a value, per attribute', () => {
    const r = resolve(chart, '1.6.1.1');
    expect(r.reportGroup).toEqual({ value: 'NON_CURRENT_ASSET', source: 'INHERITED', from: '1.6' });
    expect(r.cashFlowCategory).toEqual({ value: 'NON_CASH', source: 'OWN', from: '1.6.1.1' });
    const tax = resolve(chart, '6.17.1');
    expect(tax.reportGroup).toEqual({ value: 'INCOME_TAX', source: 'INHERITED', from: '6.17' });
    expect(tax.cashFlowCategory).toEqual({ value: 'OPERATING', source: 'INHERITED', from: '6' });
  });

  it('falls back to the seed pattern for an account without a parent (5.12, 6.41)', () => {
    const orphans = [acc('5.12', 'EXPENSE', null), acc('6.41', 'EXPENSE', null), acc('6.17', 'EXPENSE', null)];
    expect(resolve(orphans, '5.12').reportGroup).toEqual({ value: 'COGS', source: 'PATTERN', from: '5' });
    expect(resolve(orphans, '6.41').reportGroup).toEqual({ value: 'OPERATING_EXPENSE', source: 'PATTERN', from: '6' });
    // The longest row wins for the group; the category comes from the shorter row that sets one.
    const tax = resolve(orphans, '6.17');
    expect(tax.reportGroup).toEqual({ value: 'INCOME_TAX', source: 'PATTERN', from: '6.17' });
    expect(tax.cashFlowCategory).toEqual({ value: 'OPERATING', source: 'PATTERN', from: '6' });
  });

  it('prefers the parent over the pattern: a cleared 6.17 inherits from 6', () => {
    const cleared = [acc('6', 'EXPENSE', null, 'OPERATING_EXPENSE', 'OPERATING'), acc('6.17', 'EXPENSE', '6')];
    expect(resolve(cleared, '6.17').reportGroup).toEqual({ value: 'OPERATING_EXPENSE', source: 'INHERITED', from: '6' });
  });

  it('leaves an account without a patterned parent unclassified', () => {
    const r = resolve([acc('1', 'ASSET', null), acc('1.9', 'ASSET', '1')], '1.9');
    expect(r.reportGroup).toEqual({ value: null, source: null, from: null });
    expect(r.cashFlowCategory).toEqual({ value: null, source: null, from: null });
  });

  it('passes over a value that does not fit the root type (legacy tree) and uses the pattern', () => {
    // A legacy 7.x expense under the 7 revenue group: OTHER_INCOME does not fit an expense.
    const legacy = [acc('7', 'REVENUE', null, 'OTHER_INCOME', 'OPERATING'), acc('7.5', 'EXPENSE', '7')];
    expect(resolve(legacy, '7.5').reportGroup).toEqual({ value: 'OTHER_EXPENSE', source: 'PATTERN', from: '7' });
    expect(resolve(legacy, '7.5').cashFlowCategory).toEqual({ value: 'OPERATING', source: 'INHERITED', from: '7' });
    // A REVENUE account numbered 5.x has no pattern row of its root type.
    expect(resolve([acc('5.9', 'REVENUE', null)], '5.9').reportGroup.value).toBeNull();
    // CASH stored on a liability is not used.
    expect(resolve([acc('2.9', 'LIABILITY', null, null, 'CASH')], '2.9').cashFlowCategory.value).toBeNull();
  });

  it('never classifies a user account by its number: without a fitting ancestor it stays unclassified', () => {
    // Open question #1: inherit the parent, else empty and listed for review. 6.50 and 8.9 look like
    // operating / other expenses by number, but neither is a seed or system account.
    const loose = [acc('6.50', 'EXPENSE', null), acc('8.9', 'EXPENSE', null), acc('4.9.1', 'REVENUE', null)];
    for (const n of ['6.50', '8.9', '4.9.1']) {
      expect(resolve(loose, n).reportGroup).toEqual({ value: null, source: null, from: null });
      expect(resolve(loose, n).cashFlowCategory).toEqual({ value: null, source: null, from: null });
    }
  });

  it('lets a child of a parentless system account follow that account\'s pattern', () => {
    const tree = [acc('5.12', 'EXPENSE', null), acc('5.12.1', 'EXPENSE', '5.12'), acc('6.41.9', 'EXPENSE', null)];
    expect(resolve(tree, '5.12.1').reportGroup).toEqual({ value: 'COGS', source: 'PATTERN', from: '5' });
    // Without the system account on its chain, the number alone does not classify it.
    expect(resolve(tree, '6.41.9').reportGroup.value).toBeNull();
  });

  it('stops on a parent cycle instead of looping', () => {
    const cycle = [acc('6.1', 'EXPENSE', '6.2'), acc('6.2', 'EXPENSE', '6.1')];
    expect(resolve(cycle, '6.1').reportGroup).toEqual({ value: null, source: null, from: null });
    const anchored = [acc('6.1', 'EXPENSE', '6'), acc('6', 'EXPENSE', '6.1')];
    expect(resolve(anchored, '6.1').reportGroup).toEqual({ value: 'OPERATING_EXPENSE', source: 'PATTERN', from: '6' });
  });
});

describe('seed pattern', () => {
  const MIGRATION = path.resolve(
    __dirname,
    '../../../../prisma/migrations/20261203100000_account_report_attributes/migration.sql',
  );

  const STEP12_MIGRATION = path.resolve(__dirname, '../../../../prisma/migrations/20261231100000_s12_accounts_roles/migration.sql');

  it('is what the migrations backfill, row for row', () => {
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    const backfilled = [...sql.matchAll(/\('([\d.]+)',\s*'([A-Z]+)',\s*'([A-Z_]+)',\s*(?:'([A-Z_]+)'|NULL)\)/g)].map((m) => ({
      accountNumber: m[1],
      rootType: m[2],
      reportGroup: m[3],
      cashFlowCategory: m[4] ?? null,
    }));
    const later = fs.readFileSync(STEP12_MIGRATION, 'utf8').match(
      /SET "report_group" = '(\w+)', "cash_flow_category" = '(\w+)'\s+WHERE "accountNumber" = '([\d.]+)' AND "rootType" = '(\w+)'/,
    )!;
    const rows = backfilled.map((r) => (r.accountNumber === later[3] && r.rootType === later[4] ? { ...r, reportGroup: later[1], cashFlowCategory: later[2] } : r));
    expect(rows).toEqual(SEED_PATTERN);
  });

  it('is what the seed writes (prisma/seedReportPattern.ts, a copy because the runtime image has no src/)', async () => {
    const { SEED_REPORT_PATTERN } = await import(/* @vite-ignore */ SEED_PATTERN_PATH);
    expect(SEED_REPORT_PATTERN).toEqual(SEED_PATTERN);
  });

  it('lists the system accounts of the migrations as the resolver does', () => {
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    const list = sql.match(/c\.node_number IN \(([^)]*)\)/)![1];
    const first = [...list.matchAll(/'([\d.]+)'/g)].map((m) => m[1]);
    const added = [...fs.readFileSync(STEP12_MIGRATION, 'utf8').matchAll(/'([\d.]+)',\s*'[^']+',\s*'[\d.]+',\s*'EXPENSE',\s*true/g)].map((m) => m[1]);
    expect(added).toHaveLength(4);
    expect([...first, ...added].sort()).toEqual([...PATTERN_FALLBACK_NUMBERS].sort());
  });

  it('fits its own root types and lists the PRD defaults of open question #1', () => {
    for (const row of SEED_PATTERN) {
      expect(reportGroupFits(row.rootType, row.reportGroup)).toBe(true);
      if (row.cashFlowCategory) expect(cashFlowCategoryFits(row.rootType, row.cashFlowCategory)).toBe(true);
    }
    const find = (n: string) => SEED_PATTERN.find((r) => r.accountNumber === n)!;
    expect(find('1.8')).toMatchObject({ reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' });
    expect(find('1.2.3')).toMatchObject({ reportGroup: 'NON_CURRENT_ASSET', cashFlowCategory: 'INVESTING' });
    expect(find('6.17').reportGroup).toBe('INCOME_TAX');
  });
});

describe('request schema lists', () => {
  it('match the resolver constants', () => {
    expect(ReportGroupEnum.options).toEqual([...REPORT_GROUPS]);
    expect(CashFlowCategoryEnum.options).toEqual([...CASH_FLOW_CATEGORIES]);
  });

  it('match the CHECK constraints of the migration', () => {
    const sql = fs.readFileSync(
      path.resolve(__dirname, '../../../../prisma/migrations/20261203100000_account_report_attributes/migration.sql'),
      'utf8',
    );
    const listOf = (constraint: string) => {
      const block = sql.match(new RegExp(`"${constraint}" CHECK \\([^(]*\\(([^)]*)\\)`))![1];
      return [...block.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
    };
    expect(listOf('accounts_report_group_check')).toEqual([...REPORT_GROUPS]);
    expect(listOf('accounts_cash_flow_category_check')).toEqual([...CASH_FLOW_CATEGORIES]);
  });
});
