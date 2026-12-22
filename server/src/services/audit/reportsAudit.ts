// Core of scripts/repair/e9-reports-audit.ts: the read-only reports audit the accountant reviews
// before step 9 moves the financial reports onto the general ledger (plan PR-9.0, §2.7, §8 item 2).
// Nothing is written and nothing is repaired. Sections:
//   cash-prefix       accounts cash by number prefix only, not mapped to CASH, still in use (#3)
//   report-groups     proposed presentation attributes per account from the seed patterns (#1)
//   group-postings    active ledger rows on group or inactive accounts (the step-4 ledger audit
//                     section ledgerOnGroupOrInactive, not copied)
//   opening-source    opening journals and payments, tagged OPENING or only looking like one (#11)
//   aging-vs-gl       per party, invoice outstanding + opening + manual adjustments against the
//                     AR / AP ledger today (the subledger finders of arSubledgerCheck.ts),
//                     cancelled Receive/Pay whose allocation history is gone, and live Receive/Pay
//                     a legacy refund may have reduced in place (the 8.0a refund-unsourced
//                     candidates) (#4, #5)
//   recon-duplicates  ledger rows matched in several reconciliations; Completed ones with a
//                     difference (#8)
//   sales-cost        invoice stock lines without a stock-out, without or off their loaded cost (#7)
//   perf              EXPLAIN (ANALYZE, BUFFERS) of the ledger query shapes (rule 16)
// A section reading a column an older database lacks (a production dump at step 5) reports "not
// available"; each section runs under a savepoint, so a query that still fails on an older schema
// reports the section "failed" with the database's message and the sections after it run as usual.

import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { findApSubledgerDiffs, findArSubledgerDiffs, type PartySubledgerDiff } from '../ledger/arSubledgerCheck';
import { ledgerOnGroupOrInactiveSection } from '../ledger/ledgerAudit/sections/ledgerOnGroupOrInactive';
import { missingColumns } from '../purchasing/purchaseAudit';
import { allocationHistorySql, refundUnsourcedSql } from './salesPaymentAuditPaymentSql';
import { ALLOCATION_SOFT_CANCEL, PAYMENT_SOURCE_LINK } from './salesPaymentAuditTypes';
import { runPerf } from './reportsAuditPerf';
import { cashPrefixSql, openingSourceSql, reconDuplicatesSql, reportGroupsSql, salesCostSql } from './reportsAuditSql';
import {
  CASH_ACCOUNT_USERS, REPORTS_AUDIT_CSV_COLUMNS, REPORTS_AUDIT_SECTION_IDS,
  type AuditContext, type ColumnRef, type RawAuditRow, type ReportsAuditRow, type ReportsAuditSection, type ReportsAuditSectionId,
  type ReportsAuditSectionResult, type Tx,
} from './reportsAuditTypes';

export type { ReportsAuditRow, ReportsAuditSectionId, ReportsAuditSectionResult } from './reportsAuditTypes';
export { REPORTS_AUDIT_SECTION_IDS } from './reportsAuditTypes';

const col = (table: string, column: string): ColumnRef => ({ table, column });
const refName = (r: ColumnRef) => `${r.table}.${r.column}`;

async function rowsOf(tx: Tx, id: ReportsAuditSectionId, query: Prisma.Sql): Promise<ReportsAuditRow[]> {
  return (await tx.$queryRaw<RawAuditRow[]>(query)).map((r) => ({ ...r, section: id, date: r.date ? businessDayOf(r.date) : null }));
}

const querySection = (
  id: ReportsAuditSectionId, title: string, requires: readonly ColumnRef[], query: (ctx: AuditContext) => Prisma.Sql,
  optional: readonly ColumnRef[] = [],
): ReportsAuditSection => ({ id, title, requires, optional, run: (tx, ctx) => rowsOf(tx, id, query(ctx)) });

/** group-postings: the step-4 ledger audit section, rows reshaped to this audit's columns. */
async function runGroupPostings(tx: Tx): Promise<ReportsAuditRow[]> {
  return (await ledgerOnGroupOrInactiveSection.run(tx, {})).map((r) => ({
    section: 'group-postings', cause: r.cause, key: r.key, document: r.label, date: r.date, who: null, amount: r.amount, detail: r.detail,
  }));
}

const sideRows = (side: 'AR' | 'AP', diffs: readonly PartySubledgerDiff[]): ReportsAuditRow[] => diffs.map((d) => ({
  section: 'aging-vs-gl',
  cause: d.partyId === null ? `${side.toLowerCase()}-without-party` : `${side.toLowerCase()}-differs-from-gl`,
  key: d.partyId ?? '',
  document: side,
  date: null,
  who: d.partyName,
  amount: d.difference.toFixed(2),
  detail: `${side} ledger ${d.gl.toFixed(2)}, invoice outstanding + opening + manual adjustments ${d.subledger.toFixed(2)}; amount = ledger - documents`,
}));

const IN_PLACE_CAUSE = 'refund-in-place-candidate';

/**
 * aging-vs-gl: the subledger finders per side (today), then the Receive/Pay whose allocation
 * history is incomplete: cancelled ones without allocation rows, and live ones with an unallocated
 * remainder and later unsourced refunds of the same party (allocations a legacy refund reduced in
 * place; the in-place branch of the 8.0a refund-unsourced section, not copied).
 */
async function runAgingVsGl(tx: Tx, ctx: AuditContext): Promise<ReportsAuditRow[]> {
  const asRow = Prisma.sql`SELECT key, document, "date", party AS who, amount, cause, detail`;
  const inPlace = refundUnsourcedSql({ softCancel: ctx.has(ALLOCATION_SOFT_CANCEL), sourceLink: ctx.has(PAYMENT_SOURCE_LINK) });
  return [
    ...sideRows('AR', await findArSubledgerDiffs(tx)),
    ...sideRows('AP', await findApSubledgerDiffs(tx)),
    ...(await rowsOf(tx, 'aging-vs-gl', Prisma.sql`${asRow} FROM (${allocationHistorySql()}) h`)),
    ...(await rowsOf(tx, 'aging-vs-gl', Prisma.sql`${asRow} FROM (${inPlace}) r WHERE r.cause = ${IN_PLACE_CAUSE}`)),
  ];
}

const SOURCE_TYPE = col('journal_entries', 'source_type');

export const REPORTS_AUDIT_SECTIONS: readonly ReportsAuditSection[] = [
  querySection('cash-prefix', 'Accounts that are cash by number prefix only, not mapped to CASH, still in use (open question #3)',
    [], (ctx) => cashPrefixSql(CASH_ACCOUNT_USERS.filter((u) => ctx.has(u))), CASH_ACCOUNT_USERS),
  querySection('report-groups', 'Proposed report group and cash flow category per account from the seed patterns (open question #1)',
    [], () => reportGroupsSql()),
  { id: 'group-postings', title: 'Group or inactive accounts with active ledger rows (shown as group rows in the 9.L1 trial balance)',
    requires: [], run: (tx) => runGroupPostings(tx) },
  querySection('opening-source', 'Opening journals and payments, tagged OPENING or only looking like one (open question #11)',
    [SOURCE_TYPE], () => openingSourceSql()),
  { id: 'aging-vs-gl', title: 'Per party: invoices + opening + adjustments against the AR/AP ledger; incomplete allocation history (open questions #4, #5)',
    requires: [SOURCE_TYPE, col('parties', 'opening_receivable'), col('parties', 'opening_payable')],
    optional: [ALLOCATION_SOFT_CANCEL, PAYMENT_SOURCE_LINK], run: (tx, ctx) => runAgingVsGl(tx, ctx) },
  querySection('recon-duplicates', 'Ledger rows matched in several reconciliations; Completed reconciliations with a difference (open question #8)',
    [], () => reconDuplicatesSql()),
  querySection('sales-cost', 'Invoice stock lines without a stock-out, without a loaded cost, or off the posted movement value (open question #7)',
    [col('sales_invoice_items', 'unit_cost_loaded'), col('delivery_order_items', 'stock_movement_id'), col('stock_movements', 'value_delta')],
    () => salesCostSql()),
  { id: 'perf', title: 'EXPLAIN (ANALYZE, BUFFERS) of the ledger query shapes of 9.F1 (index decision)',
    requires: [SOURCE_TYPE], run: (tx) => runPerf(tx) },
];

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction. */
export async function runReportsAudit(
  tx: Tx, opts: { only?: readonly ReportsAuditSectionId[] } = {},
): Promise<ReportsAuditSectionResult[]> {
  const only = opts.only ?? [];
  const chosen = only.length === 0 ? REPORTS_AUDIT_SECTIONS : REPORTS_AUDIT_SECTIONS.filter((s) => only.includes(s.id));
  const refs = chosen.flatMap((s) => [...s.requires, ...(s.optional ?? [])]);
  const missing = new Set(await missingColumns(tx, [...new Map(refs.map((r) => [refName(r), r])).values()]));
  const ctx: AuditContext = { has: (ref) => !missing.has(refName(ref)) };
  const results: ReportsAuditSectionResult[] = [];
  for (const s of chosen) {
    const lacking = s.requires.map(refName).filter((n) => missing.has(n));
    results.push(lacking.length > 0
      ? { id: s.id, title: s.title, unavailable: lacking, failed: null, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, ...(await runGuarded(tx, s, ctx)) });
  }
  return results;
}

/** Runs one section under a savepoint, so an error it hits leaves the snapshot usable for the next one. */
async function runGuarded(tx: Tx, s: ReportsAuditSection, ctx: AuditContext): Promise<Pick<ReportsAuditSectionResult, 'failed' | 'rows'>> {
  await tx.$executeRaw`SAVEPOINT reports_audit_section`;
  try {
    const rows = await s.run(tx, ctx);
    await tx.$executeRaw`RELEASE SAVEPOINT reports_audit_section`;
    return { failed: null, rows };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT reports_audit_section`;
    return { failed: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim(), rows: [] };
  }
}

const statusRow = (id: ReportsAuditSectionId, cause: string, detail: string): ReportsAuditRow =>
  ({ section: id, cause, key: '', document: '', date: null, who: null, amount: null, detail });

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** A cell of the CSV: a plain number in `amount` stays a number (a negative one too); everything else keeps the formula guard. */
const cellOf = (r: ReportsAuditRow, c: (typeof REPORTS_AUDIT_CSV_COLUMNS)[number]): string =>
  (c === 'amount' && r.amount !== null && PLAIN_NUMBER.test(r.amount) ? r.amount : csvCell(r[c]));

/** One CSV for the accountant; a section that is not available or failed gets one row saying so. */
export function reportsAuditCsv(results: readonly ReportsAuditSectionResult[]): string {
  const lines = results.flatMap((s) => {
    const rows: ReportsAuditRow[] = s.unavailable
      ? [statusRow(s.id, 'not-available', `missing columns: ${s.unavailable.join(', ')}`)]
      : s.failed !== null ? [statusRow(s.id, 'failed', s.failed)] : s.rows;
    return rows.map((r) => REPORTS_AUDIT_CSV_COLUMNS.map((c) => cellOf(r, c)).join(','));
  });
  return `${[REPORTS_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface ReportsAuditCliOptions {
  out: string | null;
  sections: ReportsAuditSectionId[];
}

const isSectionId = (v: string): v is ReportsAuditSectionId => (REPORTS_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parseReportsAuditArgs(argv: readonly string[]): ReportsAuditCliOptions {
  const opts: ReportsAuditCliOptions = { out: null, sections: [] };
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
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${REPORTS_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
