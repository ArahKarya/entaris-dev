// Report presentation attributes of an account (E2-R22, plan step 9 §2.4): the report group places
// it in a balance sheet / profit and loss section, the cash flow category tells the cash flow report
// where a cash journal against it belongs. This is the one resolver: reports call
// resolveReportAttributes once and never classify an account by its number themselves.
// Pure; no database here.

import type { RootType } from '@prisma/client';

export const REPORT_GROUPS = [
  'CURRENT_ASSET',
  'NON_CURRENT_ASSET',
  'CURRENT_LIABILITY',
  'NON_CURRENT_LIABILITY',
  'EQUITY',
  'REVENUE',
  'COGS',
  'OPERATING_EXPENSE',
  'OTHER_INCOME',
  'OTHER_EXPENSE',
  'FINANCE_COST',
  'INCOME_TAX',
] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

/** NON_CASH: never the counter side of cash (an account the cash flow report does not expect to see). */
export const CASH_FLOW_CATEGORIES = ['CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH'] as const;
export type CashFlowCategory = (typeof CASH_FLOW_CATEGORIES)[number];

/** The report groups an account of each root type may carry (client/src/lib/accountRules.ts mirrors it). */
export const REPORT_GROUPS_BY_ROOT_TYPE: Readonly<Record<RootType, readonly ReportGroup[]>> = {
  ASSET: ['CURRENT_ASSET', 'NON_CURRENT_ASSET'],
  LIABILITY: ['CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY'],
  EQUITY: ['EQUITY'],
  REVENUE: ['REVENUE', 'OTHER_INCOME'],
  EXPENSE: ['COGS', 'OPERATING_EXPENSE', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX'],
};

export function isReportGroup(value: unknown): value is ReportGroup {
  return typeof value === 'string' && (REPORT_GROUPS as readonly string[]).includes(value);
}

export function isCashFlowCategory(value: unknown): value is CashFlowCategory {
  return typeof value === 'string' && (CASH_FLOW_CATEGORIES as readonly string[]).includes(value);
}

export function reportGroupFits(rootType: RootType, value: unknown): value is ReportGroup {
  return isReportGroup(value) && REPORT_GROUPS_BY_ROOT_TYPE[rootType].includes(value);
}

/** CASH only on an asset account; the other categories fit any root type. */
export function cashFlowCategoryFits(rootType: RootType, value: unknown): value is CashFlowCategory {
  return isCashFlowCategory(value) && (value !== 'CASH' || rootType === 'ASSET');
}

export interface SeedPatternRow {
  accountNumber: string;
  rootType: RootType;
  reportGroup: ReportGroup;
  /** null = inherit (from the parent, else a shorter pattern row). */
  cashFlowCategory: CashFlowCategory | null;
}

/**
 * The seed pattern (open question #1, PRD defaults). The migration
 * 20261203100000_account_report_attributes backfills these rows (20261231100000_s12_accounts_roles then makes
 * 1.8 a current, operating asset), and prisma/seedReportPattern.ts
 * is the seed's copy (unit tests compare all three). Here they are the last fallback, and only for a
 * chain that passes a pattern account or a PATTERN_FALLBACK_NUMBERS account (see resolveOne). A row
 * applies to its number and every number below it, the longest matching row wins, and only for the
 * same root type.
 */
export const SEED_PATTERN: readonly SeedPatternRow[] = [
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

/**
 * System accounts the seed and the loose SQL create that can end up without a parent (the loose SQL
 * runs before the seed on a new database, so 5.12 and 6.41 find no 5 / 6 to hang under). With the
 * seed pattern numbers they are the only accounts the pattern classifies by number; any other
 * account without a fitting value on itself or an ancestor stays unclassified for the accountant
 * (open question #1). The migration NOTICE lists the numbers of its day, step 12 added its own (a unit test compares them).
 */
export const PATTERN_FALLBACK_NUMBERS: readonly string[] = ['5.12', '5.13', '6.38', '6.39', '6.41', '6.42', '6.43', '6.44'];

const PATTERN_ANCHORS: ReadonlySet<string> = new Set([...SEED_PATTERN.map((r) => r.accountNumber), ...PATTERN_FALLBACK_NUMBERS]);

/** What the resolver needs of an account (a Prisma Account row fits). */
export interface AttributeAccount {
  id: string;
  accountNumber: string;
  rootType: RootType;
  parentId: string | null;
  reportGroup: string | null;
  cashFlowCategory: string | null;
}

/** OWN = set on the account; INHERITED = from an ancestor; PATTERN = from SEED_PATTERN. */
export type AttributeSource = 'OWN' | 'INHERITED' | 'PATTERN';

export interface ResolvedAttribute<T> {
  value: T | null;
  source: AttributeSource | null;
  /** The account number the value came from (the pattern row's number for PATTERN). */
  from: string | null;
}

export interface ReportAttributes {
  reportGroup: ResolvedAttribute<ReportGroup>;
  cashFlowCategory: ResolvedAttribute<CashFlowCategory>;
}

const NONE = { value: null, source: null, from: null } as const;

/** The account itself, then its ancestors, nearest first; stops at a missing parent or a cycle. */
function chainOf(account: AttributeAccount, byId: ReadonlyMap<string, AttributeAccount>): AttributeAccount[] {
  const chain: AttributeAccount[] = [];
  const seen = new Set<string>();
  let node: AttributeAccount | undefined = account;
  while (node && !seen.has(node.id)) {
    chain.push(node);
    seen.add(node.id);
    node = node.parentId ? byId.get(node.parentId) : undefined;
  }
  return chain;
}

function underPattern(accountNumber: string, patternNumber: string): boolean {
  return accountNumber === patternNumber || accountNumber.startsWith(`${patternNumber}.`);
}

/** The longest seed pattern row over `accountNumber`, of the root type, that sets `pick`. */
function patternValue<T>(
  accountNumber: string,
  rootType: RootType,
  pick: (row: SeedPatternRow) => T | null,
): ResolvedAttribute<T> {
  let best: { row: SeedPatternRow; value: T } | null = null;
  for (const row of SEED_PATTERN) {
    const value = pick(row);
    if (value === null || row.rootType !== rootType || !underPattern(accountNumber, row.accountNumber)) continue;
    if (!best || row.accountNumber.length > best.row.accountNumber.length) best = { row, value };
  }
  return best ? { value: best.value, source: 'PATTERN', from: best.row.accountNumber } : NONE;
}

/**
 * One attribute: the first value on the chain (own, then nearest ancestor) that fits the account's
 * root type; else the seed pattern over the nearest chain account that is a pattern anchor (a seed
 * pattern number or PATTERN_FALLBACK_NUMBERS), read for the account's root type; else unclassified.
 * A value that does not fit (an ancestor of another root type in a legacy tree) is passed over
 * rather than reported. A user account outside every anchor's subtree is never classified by its
 * number (open question #1: inherit the parent, else empty and listed for review).
 */
function resolveOne<T>(
  account: AttributeAccount,
  chain: readonly AttributeAccount[],
  stored: (a: AttributeAccount) => string | null,
  fits: (rootType: RootType, value: unknown) => value is T,
  pick: (row: SeedPatternRow) => T | null,
): ResolvedAttribute<T> {
  for (const node of chain) {
    const value = stored(node);
    if (value !== null && fits(account.rootType, value)) {
      return { value, source: node.id === account.id ? 'OWN' : 'INHERITED', from: node.accountNumber };
    }
  }
  for (const node of chain) {
    if (!PATTERN_ANCHORS.has(node.accountNumber)) continue;
    const fromPattern = patternValue(node.accountNumber, account.rootType, pick);
    if (fromPattern.value !== null) return fromPattern;
  }
  return NONE;
}

/** Effective attributes of every account given (pass the whole chart so parents can be found). */
export function resolveReportAttributes(accounts: readonly AttributeAccount[]): Map<string, ReportAttributes> {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out = new Map<string, ReportAttributes>();
  for (const account of accounts) {
    const chain = chainOf(account, byId);
    out.set(account.id, {
      reportGroup: resolveOne(account, chain, (a) => a.reportGroup, reportGroupFits, (r) => r.reportGroup),
      cashFlowCategory: resolveOne(account, chain, (a) => a.cashFlowCategory, cashFlowCategoryFits, (r) => r.cashFlowCategory),
    });
  }
  return out;
}
