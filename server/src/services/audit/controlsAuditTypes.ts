// Shared shapes of the read-only controls audit (scripts/repair/e8-controls-audit.ts, core in
// controlsAudit.ts): one registry of sections, each a read-only query over the caller's transaction
// that returns rows for the one CSV the accountant receives. Same pattern as the sales, payment and
// deposit audit (salesPaymentAuditTypes.ts); the column probe is the purchase audit's.

import type { Prisma } from '@prisma/client';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type { ColumnRef } from '../purchasing/purchaseAuditTypes';

export type Tx = Prisma.TransactionClient;

export const CONTROLS_AUDIT_SECTION_IDS = [
  'self-approved',
  'approval-queue',
  'approval-rules',
  'deciders',
  'aira-executing',
  'ga-vehicle',
  'control-postings',
  'cash-duplicates',
] as const;

export type ControlsAuditSectionId = (typeof CONTROLS_AUDIT_SECTION_IDS)[number];

export interface ControlsAuditRow {
  section: ControlsAuditSectionId;
  /** Machine-readable reason, kebab-case, stable for the accountant's filters. */
  cause: string;
  /** Id of the record the finding is about (request, rule, role, service log, journal line or cash book row). */
  key: string;
  /** Number of the document the row belongs to (request number, PI, JV, cash book draft row) or a role / document type. */
  document: string;
  /** Business day (WIB) of that document, or null. */
  date: string | null;
  /** The person, role or party the finding is about, or null. */
  who: string | null;
  /** Money the finding is about, 2 decimals, or null. */
  amount: string | null;
  detail: string;
}

/** What a section query returns: a row without its section, with the document date as stored. */
export type RawAuditRow = Omit<ControlsAuditRow, 'section' | 'date'> & { date: Date | null };

/** Columns from a later step a section adapts to (they change the query, never make it unavailable). */
export interface AuditContext {
  has(ref: ColumnRef): boolean;
}

export interface ControlsAuditSection {
  id: ControlsAuditSectionId;
  title: string;
  /** Columns beyond the base tables; when one is missing the section reports "not available". */
  requires: readonly ColumnRef[];
  /** Columns the section uses when present (e.g. the required-role snapshot of 8.C1). */
  optional?: readonly ColumnRef[];
  run(tx: Tx, ctx: AuditContext): Promise<ControlsAuditRow[]>;
}

export interface ControlsAuditSectionResult {
  id: ControlsAuditSectionId;
  title: string;
  /** Missing `table.column` names when the database is too old for the section, else null. */
  unavailable: string[] | null;
  /** The database's message when the section's query failed (an older schema the probe missed), else null. */
  failed: string | null;
  rows: ControlsAuditRow[];
}

export const CONTROLS_AUDIT_CSV_COLUMNS = ['section', 'cause', 'key', 'document', 'date', 'who', 'amount', 'detail'] as const;

/** Required-role snapshot on the request (8.C1); without it the role comes from the active rules. */
export const REQUIRED_ROLE_SNAPSHOT: ColumnRef = { table: 'approval_requests', column: 'required_role' };
/** Requests their requester runs with one press (13.C2a): nobody else was ever to decide them. */
export const OWN_CONFIRM: ColumnRef = { table: 'approval_requests', column: 'confirm_mode' };
/** Whether the value of a request of AIRA is known (13.A1a); without it no such value is. */
export const AMOUNT_STATE: ColumnRef = { table: 'approval_requests', column: 'amount_state' };
/** Payment request decisions, read by self-approved when the table is there. */
export const PAYMENT_REQUEST_DECIDERS: ColumnRef = { table: 'payment_requests', column: 'director_approved_by' };
/** Every settlement journal of a request (10.P1a); without it only the latest, settlement_journal_id. */
export const REQUEST_JOURNALS: ColumnRef = { table: 'payment_request_journals', column: 'journal_entry_id' };

/** Request statuses still waiting for a decision (NeedsRevision comes back to Pending on resubmit). */
export const OPEN_REQUEST_STATUSES = ['Pending', 'NeedsRevision'] as const;
/** The capability that decides requests today (constants/modules.ts) and the module whose edit right 8.C1 adds to it. */
export const DECIDE_CAP = 'approval.decide';
export const APPROVALS_MODULE = 'approvals';
