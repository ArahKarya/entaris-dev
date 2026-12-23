// Core of scripts/repair/e11-legacy-audit.ts: the read-only audit of old ledger data the accountant
// reviews before any repair of step 11 runs, and the operator repeats after each stage of the data runbook
// (plan step 11, PR-11.0a, §8). Nothing is written and nothing is repaired. Sections:
//   closed-year-snapshot  per closed year, totals and hash now and at the close, accounts that moved since
//   closed-year-changes   journals and ledger rows written or cancelled in a closed year after its close,
//                         and journals of an open year booked to one (post-close-misbooked, #5)
//   readiness             what every detection check finds today
//   class-forecast        how many findings the ledger repairs could write, per class (#2, #5)
//   cogs-queue            the old COGS queue and its settlement journals (#7, #18)
//   sales-totals          negative documents per table and the state of the CHECK on them (#12)
// A section reading a column an older database lacks reports "not available"; each section runs under a
// savepoint, so one that fails is reported with the database's message and the next ones run.

import { businessToday } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { missingColumns } from '../purchasing/purchaseAudit';
import { classForecast, readiness } from './legacyAuditLedger';
import { cogsQueue, salesTotals } from './legacyAuditSales';
import { closedYearChanges, snapshotFindings, takeClosedYearSnapshot, type ClosedYearSnapshot } from './legacyClosedYears';
import {
  LEGACY_AUDIT_CSV_COLUMNS, LEGACY_AUDIT_SECTION_IDS, finding, guarded,
  type LegacyAuditContext, type LegacyAuditRow, type LegacyAuditSection, type LegacyAuditSectionId, type LegacyAuditSectionResult, type Tx,
} from './legacyAuditTypes';

const cols = (table: string, ...columns: string[]) => columns.map((column) => ({ table, column }));
const CANCELLED_AT = cols('journal_entries', 'cancelled_at');

export const LEGACY_AUDIT_SECTIONS: readonly LegacyAuditSection[] = [
  { id: 'closed-year-snapshot', title: 'Closed years: debit and credit per account now and at the close (compare later with e11-closed-year-compare)',
    requires: CANCELLED_AT, run: async (_tx, ctx) => snapshotFindings(await ctx.snapshot()) },
  { id: 'closed-year-changes', title: 'Journals and ledger rows written or cancelled in a closed year after its close (open question #5)',
    requires: [...CANCELLED_AT, ...cols('journal_entries', 'source_type')], run: closedYearChanges },
  { id: 'readiness', title: 'Findings of every detection check today; compare with the run before this stage', requires: [], run: (tx, ctx) => readiness(tx, ctx.today) },
  { id: 'class-forecast', title: 'Ledger repairs 11.L1-11.L3: journals per class (open questions #2, #5)',
    requires: cols('period_lock', 'lock_date'), run: classForecast },
  { id: 'cogs-queue', title: 'Old COGS queue: rows still open or of cancelled invoices, and their settlement journals (open questions #7, #18)',
    requires: [...cols('cogs_backfill_settlements', 'journal_entry_id'), ...cols('stock_movements', 'value_delta')], run: cogsQueue },
  { id: 'sales-totals', title: 'Sales documents with a negative total and the CHECK constraints (open question #12)', requires: [], run: salesTotals },
];

export interface LegacyAuditResult {
  sections: LegacyAuditSectionResult[];
  /** The closed years behind closed-year-snapshot, for its own file; null when that section did not run. */
  snapshot: ClosedYearSnapshot | null;
}

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction, as of the business day of `now`. */
export async function runLegacyAudit(tx: Tx, opts: { only?: readonly LegacyAuditSectionId[]; now?: Date } = {}): Promise<LegacyAuditResult> {
  const only = opts.only ?? [];
  const chosen = only.length === 0 ? LEGACY_AUDIT_SECTIONS : LEGACY_AUDIT_SECTIONS.filter((s) => only.includes(s.id));
  const missing = new Set(await missingColumns(tx, [...new Map(chosen.flatMap((s) => s.requires).map((r) => [`${r.table}.${r.column}`, r])).values()]));
  let snapshot: ClosedYearSnapshot | null = null;
  const ctx: LegacyAuditContext = {
    today: businessToday(opts.now),
    snapshot: async () => { snapshot = snapshot ?? await takeClosedYearSnapshot(tx); return snapshot; },
  };
  const sections: LegacyAuditSectionResult[] = [];
  for (const s of chosen) {
    const base = { id: s.id, title: s.title };
    const lacking = s.requires.map((r) => `${r.table}.${r.column}`).filter((n) => missing.has(n));
    if (lacking.length > 0) {
      sections.push({ ...base, unavailable: lacking, failed: null, rows: [] });
      continue;
    }
    const result = await guarded(tx, () => s.run(tx, ctx));
    sections.push(result.ok
      ? { ...base, unavailable: null, failed: null, rows: result.value.map((r) => ({ section: s.id, ...r })) }
      : { ...base, unavailable: null, failed: result.message, rows: [] });
  }
  return { sections, snapshot };
}

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** A plain number in `amount` stays a number (a negative one too); everything else keeps the formula guard. */
const cellOf = (r: LegacyAuditRow, c: (typeof LEGACY_AUDIT_CSV_COLUMNS)[number]): string =>
  (c === 'amount' && r.amount !== null && PLAIN_NUMBER.test(r.amount) ? r.amount : csvCell(r[c]));

/** One CSV for the accountant; a section that is not available or failed gets one row saying so. */
export function legacyAuditCsv(sections: readonly LegacyAuditSectionResult[]): string {
  const lines = sections.flatMap((s) => {
    const status = (cause: string, detail: string): LegacyAuditRow[] => [{ section: s.id, ...finding(cause, { detail }) }];
    const rows = s.unavailable ? status('not-available', `missing columns: ${s.unavailable.join(', ')}`)
      : s.failed !== null ? status('failed', s.failed) : s.rows;
    return rows.map((r) => LEGACY_AUDIT_CSV_COLUMNS.map((c) => cellOf(r, c)).join(','));
  });
  return `${[LEGACY_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface LegacyAuditCliOptions {
  out: string | null;
  sections: LegacyAuditSectionId[];
}

const isSectionId = (v: string): v is LegacyAuditSectionId => (LEGACY_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parseLegacyAuditArgs(argv: readonly string[]): LegacyAuditCliOptions {
  const opts: LegacyAuditCliOptions = { out: null, sections: [] };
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
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${LEGACY_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
