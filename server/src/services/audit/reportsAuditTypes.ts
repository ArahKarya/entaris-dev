// Shared shapes of the read-only reports audit (scripts/repair/e9-reports-audit.ts, core in
// reportsAudit.ts): one registry of sections, each a read-only query over the caller's transaction
// that returns rows for the one CSV the accountant receives. Same pattern as the controls audit
// (controlsAuditTypes.ts); the column probe is the purchase audit's.

import type { Prisma } from '@prisma/client';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type Tx = Prisma.TransactionClient;

export const REPORTS_AUDIT_SECTION_IDS = [
  'cash-prefix',
  'report-groups',
  'group-postings',
  'opening-source',
  'aging-vs-gl',
  'recon-duplicates',
  'sales-cost',
  'perf',
] as const;

export type ReportsAuditSectionId = (typeof REPORTS_AUDIT_SECTION_IDS)[number];

export interface ReportsAuditRow {
  section: ReportsAuditSectionId;
  /** Machine-readable reason, kebab-case, stable for the accountant's filters. */
  cause: string;
  /** Id of the record the finding is about (account, journal, payment, party, ledger row, invoice line or query). */
  key: string;
  /** Account number, document number or query name the row belongs to. */
  document: string;
  /** Business day (WIB) of that document, or null. */
  date: string | null;
  /** The account name, party or proposal the finding is about, or null. */
  who: string | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

/** What a section query returns: a row without its section, with the document date as stored. */
export type RawAuditRow = Omit<ReportsAuditRow, 'section' | 'date'> & { date: Date | null };

/** Columns from a later step a section adapts to (they change the query, never make it unavailable). */
export interface AuditContext {
  has(ref: ColumnRef): boolean;
}

export interface ReportsAuditSection {
  id: ReportsAuditSectionId;
  title: string;
  /** Columns beyond the base tables; when one is missing the section reports "not available". */
  requires: readonly ColumnRef[];
  /** Columns the section uses when present. */
  optional?: readonly ColumnRef[];
  run(tx: Tx, ctx: AuditContext): Promise<ReportsAuditRow[]>;
}

export interface ReportsAuditSectionResult {
  id: ReportsAuditSectionId;
  title: string;
  /** Missing `table.column` names when the database is too old for the section, else null. */
  unavailable: string[] | null;
  /** The database's message when the section's query failed (an older schema the probe missed), else null. */
  failed: string | null;
  rows: ReportsAuditRow[];
}

export const REPORTS_AUDIT_CSV_COLUMNS = ['section', 'cause', 'key', 'document', 'date', 'who', 'amount', 'detail'] as const;

/** Tables that point at a cash account; cash-prefix counts their rows when the column is there. */
export const CASH_ACCOUNT_USERS: readonly ColumnRef[] = [
  { table: 'payments', column: 'account_id' },
  { table: 'payment_requests', column: 'cash_account_id' },
  { table: 'payment_requests', column: 'settlement_cash_account_id' },
  { table: 'cash_book_drafts', column: 'cash_account_id' },
  { table: 'bank_reconciliations', column: 'account_id' },
  { table: 'project_guarantees', column: 'account_id' },
];

/** The number every cash and bank account starts with today (assertCashAccount in services/paymentRequestService.ts). */
export const CASH_NUMBER_PREFIX = '1.1';

/**
 * Presentation attributes proposed per seed account number (open question #1, PRD default): the
 * nearest account up the parent chain whose number is listed gives its pair. `BY_ROOT` takes the
 * account's own root type (7.x and 8.x: other income or other expense, no exchange split). Input
 * for the accountant only; reports resolve attributes in services/coa/reportAttributes.ts (9.G1).
 */
export const BY_ROOT = 'BY_ROOT';
export const REPORT_GROUP_PROPOSAL: readonly (readonly [number: string, reportGroup: string, cashFlow: string])[] = [
  ['1.1', 'CURRENT_ASSET', 'CASH'],
  ['1.2', 'CURRENT_ASSET', 'OPERATING'],
  ['1.2.3', 'NON_CURRENT_ASSET', 'INVESTING'],
  ['1.3', 'CURRENT_ASSET', 'OPERATING'],
  ['1.4', 'CURRENT_ASSET', 'OPERATING'],
  ['1.5', 'CURRENT_ASSET', 'OPERATING'],
  ['1.6', 'NON_CURRENT_ASSET', 'INVESTING'],
  ['1.7', 'NON_CURRENT_ASSET', 'INVESTING'],
  ['1.8', 'NON_CURRENT_ASSET', 'INVESTING'],
  ['2.1', 'CURRENT_LIABILITY', 'OPERATING'],
  ['2.2', 'CURRENT_LIABILITY', 'OPERATING'],
  ['2.3', 'NON_CURRENT_LIABILITY', 'FINANCING'],
  ['3', 'EQUITY', 'FINANCING'],
  ['4', 'REVENUE', 'OPERATING'],
  ['5', 'COGS', 'OPERATING'],
  ['6', 'OPERATING_EXPENSE', 'OPERATING'],
  ['6.17', 'INCOME_TAX', 'OPERATING'],
  ['7', BY_ROOT, 'OPERATING'],
  ['8', BY_ROOT, 'OPERATING'],
];

/** Report groups each root type may take (the cross-check 9.G1 adds to services/coa/accountRules.ts). */
export const GROUPS_OF_ROOT: Readonly<Record<string, readonly string[]>> = {
  ASSET: ['CURRENT_ASSET', 'NON_CURRENT_ASSET'],
  LIABILITY: ['CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY'],
  EQUITY: ['EQUITY'],
  REVENUE: ['REVENUE', 'OTHER_INCOME'],
  EXPENSE: ['COGS', 'OPERATING_EXPENSE', 'OTHER_EXPENSE', 'FINANCE_COST', 'INCOME_TAX'],
};
