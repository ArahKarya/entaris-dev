// Shared shapes of the read-only registers audit (scripts/repair/e10-registers-audit.ts, core in
// registersAudit.ts): one registry of sections, each a read-only query over the caller's transaction
// that returns rows for the one CSV the accountant receives. Same pattern as the reports audit
// (reportsAuditTypes.ts); the column probe is the purchase audit's.

import { Prisma } from '@prisma/client';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type Tx = Prisma.TransactionClient;

export const REGISTERS_AUDIT_SECTION_IDS = [
  'asset-schedule',
  'asset-gl',
  'depreciation-orphans',
  'recurring',
  'guarantees',
  'advances',
  'payment-requests',
  'register-accounts',
] as const;

export type RegistersAuditSectionId = (typeof REGISTERS_AUDIT_SECTION_IDS)[number];

/** A finding, without its section. */
export interface AuditFinding {
  /** Machine-readable reason, kebab-case, stable for the accountant's filters. */
  cause: string;
  /** Id of the record the finding is about (asset, journal, template, guarantee, request, account, user or group). */
  key: string;
  /** Number of the document or account the row belongs to. */
  document: string;
  /** Business day (WIB) of the finding, or null. */
  date: string | null;
  /** The asset, party, template or user the finding is about, or null. */
  who: string | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

export interface RegistersAuditRow extends AuditFinding {
  section: RegistersAuditSectionId;
}

/** What a section query returns: a finding with the document date as stored. */
export type RawAuditRow = Omit<AuditFinding, 'date'> & { date: Date | null };

export interface AuditContext {
  /** Business day of the run (YYYY-MM-DD): what is due, balances as of, the last 12 months. */
  today: string;
  /** Whether this database has an optional column (it changes the query, never makes the section unavailable). */
  has(ref: ColumnRef): boolean;
}

export interface RegistersAuditSection {
  id: RegistersAuditSectionId;
  title: string;
  /** Columns the section cannot do without; when one is missing it reports "not available". */
  requires: readonly ColumnRef[];
  /** Columns of step 10 the section uses when present, so it can run again after the step 10 migrations. */
  optional?: readonly ColumnRef[];
  run(tx: Tx, ctx: AuditContext): Promise<AuditFinding[]>;
}

export interface RegistersAuditSectionResult {
  id: RegistersAuditSectionId;
  title: string;
  /** Missing `table.column` names when the database is too old for the section, else null. */
  unavailable: string[] | null;
  /** The database's message when the section's query failed (an older schema the probe missed), else null. */
  failed: string | null;
  rows: RegistersAuditRow[];
}

export const REGISTERS_AUDIT_CSV_COLUMNS = ['section', 'cause', 'key', 'document', 'date', 'who', 'amount', 'detail'] as const;

/** Roles whose accounts have a register (plan §2.2); the last one exists from 10.F1 on. */
export const REGISTER_ROLES = [
  'FIXED_ASSET', 'ACCUM_DEPRECIATION', 'PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_REIMBURSE_PAYABLE',
] as const;

/** Set by the disposal journal of 10.A3a; without the column every Disposed asset is without a journal. */
export const DISPOSAL_JOURNAL: ColumnRef = { table: 'fixed_assets', column: 'disposal_journal_entry_id' };
/** Accumulated depreciation an asset was registered with (10.A0); opening_as_of and acquisition_source came with it. */
export const OPENING_ACCUMULATED: ColumnRef = { table: 'fixed_assets', column: 'opening_accumulated' };
/** Whether an asset is depreciated from its purchase month or the month after (step 12). */
export const DEPRECIATION_START: ColumnRef = { table: 'fixed_assets', column: 'depreciation_start' };
/** Settlement and accrual journals of a payment request (10.P1a); before it only settlement_journal_id. */
export const REQUEST_JOURNALS: ColumnRef = { table: 'payment_request_journals', column: 'journal_entry_id' };
/** Guarantees registered without a journal (10.J2); opening_as_of and guarantee_account_id came with it. */
export const GUARANTEE_OPENING: ColumnRef = { table: 'project_guarantees', column: 'is_opening' };
/** Opening balances per employee (10.E2b). */
export const ADVANCE_OPENINGS: ColumnRef = { table: 'employee_advance_openings', column: 'as_of' };

/** Most runs a template catches up on by itself (open question #8 default); other frequencies: DEFAULT_CATCH_UP_LIMIT. */
export const CATCH_UP_LIMITS: Readonly<Record<string, number>> = { daily: 7, weekly: 4 };
export const DEFAULT_CATCH_UP_LIMIT = 3;

/** Open question #16 defaults: two bills of one vendor within 1% and 60 days may be the same bill. */
export const DUPLICATE_BILL_TOLERANCE = 0.01;
export const DUPLICATE_BILL_DAYS = 60;

export const roleIn = (col: string, roles: readonly string[]): Prisma.Sql => Prisma.sql`${Prisma.raw(col)} IN (${Prisma.join([...roles])})`;

/** Journal still in the books. */
export const liveJournal = (je: string): Prisma.Sql => Prisma.sql`${Prisma.raw(je)}.status::text NOT IN ('Draft', 'Cancelled')`;

/** Accounts that hold or held a role: mapped now, or left by a role move. */
export const roleAccountsSql = (roles: readonly string[]): Prisma.Sql => Prisma.sql`
  SELECT m.account_id, m.role FROM system_account_mappings m WHERE ${roleIn('m.role', roles)}
  UNION SELECT v.from_account_id, v.role FROM system_account_role_moves v WHERE ${roleIn('v.role', roles)}`;

/** Live journals that reclassed a role's balance away from `account` (sourceKeys.remap: REMAP:role:from:to:day). */
export const reclassFrom = (je: string, role: string, account: Prisma.Sql): Prisma.Sql => {
  const key = Prisma.raw(`${je}.source_key`);
  return Prisma.sql`split_part(${key}, ':', 1) = 'REMAP' AND split_part(${key}, ':', 2) = ${role}
    AND split_part(${key}, ':', 3) = ${account} AND ${liveJournal(je)}`;
};
