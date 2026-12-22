/**
 * Mirrors server/src/services/coa/accountRules.ts (a server parity test keeps the prefix table
 * identical): which root type an account number implies and which numbers are valid. The server
 * has the last word; this only lets the form prefill and warn early.
 */

export type RootType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';

/** First segment of an account number -> root type. 7 is other income; 8 stays an expense. */
export const ROOT_TYPE_BY_PREFIX: Readonly<Record<string, RootType>> = {
  '1': 'ASSET',
  '2': 'LIABILITY',
  '3': 'EQUITY',
  '4': 'REVENUE',
  '5': 'EXPENSE',
  '6': 'EXPENSE',
  '7': 'REVENUE',
  '8': 'EXPENSE',
};

/** Dotted digits, first segment 1-8: "1", "6.19", "2.1.1.01". */
const NUMBER_PATTERN = /^[1-8](\.\d+)*$/;

export function normalizeAccountNumber(raw: string): string {
  return raw.trim();
}

export function isValidAccountNumber(accountNumber: string): boolean {
  return NUMBER_PATTERN.test(accountNumber);
}

export function numberPrefix(accountNumber: string): string {
  return accountNumber.split('.')[0];
}

/** Root type the number's first segment implies, or null outside 1-8. */
export function deriveRootType(accountNumber: string): RootType | null {
  return ROOT_TYPE_BY_PREFIX[numberPrefix(normalizeAccountNumber(accountNumber))] ?? null;
}

export function prefixChanged(from: string, to: string): boolean {
  return numberPrefix(from) !== numberPrefix(to);
}

/**
 * Report attributes (E2-R22): the report groups each root type may carry (mirrors
 * REPORT_GROUPS_BY_ROOT_TYPE in server/src/services/coa/reportAttributes.ts; the same parity test).
 */
export const REPORT_GROUPS_BY_ROOT_TYPE: Readonly<Record<RootType, readonly string[]>> = {
  ASSET: ['CURRENT_ASSET', 'NON_CURRENT_ASSET'],
  LIABILITY: ['CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY'],
  EQUITY: ['EQUITY'],
  REVENUE: ['REVENUE', 'OTHER_INCOME'],
  EXPENSE: ['COGS', 'OPERATING_EXPENSE', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX'],
};

export const CASH_FLOW_CATEGORIES = ['CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH'] as const;

/** Cash flow categories an account of the root type may carry: CASH only on an asset. */
export function cashFlowCategoriesFor(rootType: string): readonly string[] {
  return rootType === 'ASSET' ? CASH_FLOW_CATEGORIES : CASH_FLOW_CATEGORIES.filter((c) => c !== 'CASH');
}
