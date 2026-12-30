// Report attributes of the seed pattern (E2-R22, open question #1 PRD defaults) that the seed writes on
// the accounts it creates. A literal copy of SEED_PATTERN in src/services/coa/reportAttributes.ts and of
// the VALUES of prisma/migrations/20261203100000_account_report_attributes, with 1.8 as
// 20261231100000_s12_accounts_roles changed it (the runtime image ships
// prisma/ but not src/, so the seed cannot import from src; reportAttributes.test.ts compares the three).

export interface SeedReportPatternRow {
  accountNumber: string;
  rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
  reportGroup: string;
  /** null = inherit from the parent. */
  cashFlowCategory: string | null;
}

export const SEED_REPORT_PATTERN: readonly SeedReportPatternRow[] = [
  { accountNumber: '1.1', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH' },
  { accountNumber: '1.2', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' },
  { accountNumber: '1.2.3', rootType: 'ASSET', reportGroup: 'NON_CURRENT_ASSET', cashFlowCategory: 'INVESTING' },
  { accountNumber: '1.3', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' },
  { accountNumber: '1.4', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' },
  { accountNumber: '1.5', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' },
  { accountNumber: '1.6', rootType: 'ASSET', reportGroup: 'NON_CURRENT_ASSET', cashFlowCategory: 'INVESTING' },
  { accountNumber: '1.7', rootType: 'ASSET', reportGroup: 'NON_CURRENT_ASSET', cashFlowCategory: 'INVESTING' },
  { accountNumber: '1.8', rootType: 'ASSET', reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' },
  { accountNumber: '2.1', rootType: 'LIABILITY', reportGroup: 'CURRENT_LIABILITY', cashFlowCategory: 'OPERATING' },
  { accountNumber: '2.2', rootType: 'LIABILITY', reportGroup: 'CURRENT_LIABILITY', cashFlowCategory: 'OPERATING' },
  { accountNumber: '2.3', rootType: 'LIABILITY', reportGroup: 'NON_CURRENT_LIABILITY', cashFlowCategory: 'FINANCING' },
  { accountNumber: '3', rootType: 'EQUITY', reportGroup: 'EQUITY', cashFlowCategory: 'FINANCING' },
  { accountNumber: '4', rootType: 'REVENUE', reportGroup: 'REVENUE', cashFlowCategory: 'OPERATING' },
  { accountNumber: '5', rootType: 'EXPENSE', reportGroup: 'COGS', cashFlowCategory: 'OPERATING' },
  { accountNumber: '6', rootType: 'EXPENSE', reportGroup: 'OPERATING_EXPENSE', cashFlowCategory: 'OPERATING' },
  { accountNumber: '6.17', rootType: 'EXPENSE', reportGroup: 'INCOME_TAX', cashFlowCategory: null },
  { accountNumber: '7', rootType: 'REVENUE', reportGroup: 'OTHER_INCOME', cashFlowCategory: 'OPERATING' },
  { accountNumber: '7', rootType: 'EXPENSE', reportGroup: 'OTHER_EXPENSE', cashFlowCategory: 'OPERATING' },
  { accountNumber: '8', rootType: 'EXPENSE', reportGroup: 'OTHER_EXPENSE', cashFlowCategory: 'OPERATING' },
  { accountNumber: '8', rootType: 'REVENUE', reportGroup: 'OTHER_INCOME', cashFlowCategory: 'OPERATING' },
  { accountNumber: '8.1', rootType: 'EXPENSE', reportGroup: 'FINANCE_COST', cashFlowCategory: null },
];
