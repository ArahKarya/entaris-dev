// Core of scripts/repair/e8-controls-audit.ts: the read-only controls audit the accountant and the
// owner review before step 8 ships the control rules (plan PR-8.0b, §8 item 2 (i); decisions
// #24-#30). Nothing is written and nothing is repaired. Sections:
//   self-approved     requests decided by their own requester; payment requests verified or
//                     approved by their requester
//   approval-queue    open requests no one but the requester could decide after 8.C1
//   approval-rules    every approval rule: in effect today, without effect, inactive, unknown role
//   deciders          active roles that decide requests, with their active users
//   aira-executing    AIRA requests stuck in Executing / NeedsCheck, or Pending after a failed run
//   ga-vehicle        billed service logs without journal, direct vehicle journals off EXPENSE /
//                     CASH, invoice journals cancelled while the invoice is active (G-31)
//   control-postings  cash book and payment request journal lines on control or tax accounts
//   cash-duplicates   posted cash book rows whose cash line has a twin elsewhere in the ledger
// A section reading a column an older database lacks (a production dump at step 5) reports "not
// available"; the 8.C1 required-role snapshot, the payment request table, its journal list (10.P1a),
// confirm_mode (13.C2a) and amount_state (13.A1a) only refine a query when present. Each section runs
// under a savepoint, so a query that still fails on an older schema reports the section "failed" with
// the database's message and the sections after it run as usual.

import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { missingColumns } from '../purchasing/purchaseAudit';
import { cashDuplicatesSql, controlPostingsSql, gaVehicleSql } from './controlsAuditLedgerSql';
import { airaExecutingSql, approvalQueueSql, approvalRulesSql, decidersSql, selfApprovedSql } from './controlsAuditSql';
import {
  AMOUNT_STATE, CONTROLS_AUDIT_CSV_COLUMNS, CONTROLS_AUDIT_SECTION_IDS, OWN_CONFIRM, PAYMENT_REQUEST_DECIDERS, REQUEST_JOURNALS, REQUIRED_ROLE_SNAPSHOT,
  type AuditContext, type ColumnRef, type ControlsAuditRow, type ControlsAuditSection, type ControlsAuditSectionId,
  type ControlsAuditSectionResult, type RawAuditRow, type Tx,
} from './controlsAuditTypes';

export type { ControlsAuditRow, ControlsAuditSectionId, ControlsAuditSectionResult } from './controlsAuditTypes';
export { CONTROLS_AUDIT_SECTION_IDS } from './controlsAuditTypes';

const col = (table: string, column: string): ColumnRef => ({ table, column });
const refName = (r: ColumnRef) => `${r.table}.${r.column}`;

const section = (
  id: ControlsAuditSectionId, title: string, requires: readonly ColumnRef[], query: (ctx: AuditContext) => Prisma.Sql,
  optional: readonly ColumnRef[] = [],
): ControlsAuditSection => ({
  id, title, requires, optional,
  run: async (tx, ctx) => (await tx.$queryRaw<RawAuditRow[]>(query(ctx)))
    .map((r) => ({ ...r, section: id, date: r.date ? businessDayOf(r.date) : null })),
});

const REQUESTS = [col('approval_requests', 'requested_by'), col('approval_requests', 'rejected_by'), col('approval_requests', 'decided_at')];
const RBAC = [col('roles', 'is_super_admin'), col('role_capabilities', 'capability'), col('role_permissions', 'can_edit')];
const CASH_BOOK = [col('cash_book_draft_rows', 'journal_entry_id'), col('cash_book_drafts', 'cash_account_id')];

export const CONTROLS_AUDIT_SECTIONS: readonly ControlsAuditSection[] = [
  section('self-approved', 'Requests decided by their own requester; payment requests verified or approved by their requester (decisions #24, #25)',
    REQUESTS, (ctx) => selfApprovedSql({ paymentRequests: ctx.has(PAYMENT_REQUEST_DECIDERS), ownConfirm: ctx.has(OWN_CONFIRM) }), [PAYMENT_REQUEST_DECIDERS, OWN_CONFIRM]),
  section('approval-queue', 'Open requests no one but the requester could decide after 8.C1 (decisions #24, #27)',
    [...REQUESTS, ...RBAC, col('approval_rules', 'required_role')], (ctx) => approvalQueueSql({ snapshot: ctx.has(REQUIRED_ROLE_SNAPSHOT), ownConfirm: ctx.has(OWN_CONFIRM), amountState: ctx.has(AMOUNT_STATE) }),
    [REQUIRED_ROLE_SNAPSHOT, OWN_CONFIRM, AMOUNT_STATE]),
  section('approval-rules', 'Approval rules per document type: in effect today, without effect, inactive, unknown role (decision #27)',
    [col('approval_rules', 'required_role'), col('approval_rules', 'min_amount'), col('roles', 'is_active')], () => approvalRulesSql()),
  section('deciders', 'Roles that decide approval requests, with their active users (decisions #24, #26)',
    RBAC, () => decidersSql()),
  section('aira-executing', 'AIRA requests in Executing or NeedsCheck, or Pending after a failed execution',
    [...REQUESTS, col('approval_requests', 'payload')], () => airaExecutingSql()),
  section('ga-vehicle', 'Vehicle service journals: billed logs without journal, direct journals off EXPENSE/CASH, cancelled invoice journals (G-31)',
    [col('ga_vehicle_service_logs', 'purchase_invoice_id'), col('ga_vehicle_service_logs', 'journal_entry_id'), col('ga_vehicle_service_logs', 'source')],
    () => gaVehicleSql()),
  section('control-postings', 'Cash book and payment request journal lines on control or tax accounts (decision #28)',
    [...CASH_BOOK, col('payment_requests', 'settlement_journal_id')], (ctx) => controlPostingsSql({ requestJournals: ctx.has(REQUEST_JOURNALS) }),
    [REQUEST_JOURNALS]),
  section('cash-duplicates', 'Posted cash book rows with a twin entry in the ledger: same cash account, day, side and amount (decision #30)',
    [...CASH_BOOK, col('cash_book_draft_rows', 'direction')], () => cashDuplicatesSql()),
];

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction. */
export async function runControlsAudit(
  tx: Tx, opts: { only?: readonly ControlsAuditSectionId[] } = {},
): Promise<ControlsAuditSectionResult[]> {
  const only = opts.only ?? [];
  const chosen = only.length === 0 ? CONTROLS_AUDIT_SECTIONS : CONTROLS_AUDIT_SECTIONS.filter((s) => only.includes(s.id));
  const refs = chosen.flatMap((s) => [...s.requires, ...(s.optional ?? [])]);
  const missing = new Set(await missingColumns(tx, [...new Map(refs.map((r) => [refName(r), r])).values()]));
  const ctx: AuditContext = { has: (ref) => !missing.has(refName(ref)) };
  const results: ControlsAuditSectionResult[] = [];
  for (const s of chosen) {
    const lacking = s.requires.map(refName).filter((n) => missing.has(n));
    results.push(lacking.length > 0
      ? { id: s.id, title: s.title, unavailable: lacking, failed: null, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, ...(await runGuarded(tx, s, ctx)) });
  }
  return results;
}

/** Runs one section under a savepoint, so an error it hits leaves the snapshot usable for the next one. */
async function runGuarded(tx: Tx, s: ControlsAuditSection, ctx: AuditContext): Promise<Pick<ControlsAuditSectionResult, 'failed' | 'rows'>> {
  await tx.$executeRaw`SAVEPOINT controls_audit_section`;
  try {
    const rows = await s.run(tx, ctx);
    await tx.$executeRaw`RELEASE SAVEPOINT controls_audit_section`;
    return { failed: null, rows };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT controls_audit_section`;
    return { failed: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim(), rows: [] };
  }
}

const statusRow = (id: ControlsAuditSectionId, cause: string, detail: string): ControlsAuditRow =>
  ({ section: id, cause, key: '', document: '', date: null, who: null, amount: null, detail });

/** One CSV for the accountant; a section that is not available or failed gets one row saying so. */
export function controlsAuditCsv(results: readonly ControlsAuditSectionResult[]): string {
  const lines = results.flatMap((s) => {
    const rows: ControlsAuditRow[] = s.unavailable
      ? [statusRow(s.id, 'not-available', `missing columns: ${s.unavailable.join(', ')}`)]
      : s.failed !== null ? [statusRow(s.id, 'failed', s.failed)] : s.rows;
    return rows.map((r) => CONTROLS_AUDIT_CSV_COLUMNS.map((c) => csvCell(r[c])).join(','));
  });
  return `${[CONTROLS_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface ControlsAuditCliOptions {
  out: string | null;
  sections: ControlsAuditSectionId[];
}

const isSectionId = (v: string): v is ControlsAuditSectionId => (CONTROLS_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parseControlsAuditArgs(argv: readonly string[]): ControlsAuditCliOptions {
  const opts: ControlsAuditCliOptions = { out: null, sections: [] };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = value(i++, a);
    else if (a === '--section') {
      const id = value(i++, a);
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${CONTROLS_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
