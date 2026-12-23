// The closed-year snapshot as a file, and a later state of the book compared with it (plan step 11,
// PR-11.0a; successMetrics #4). scripts/repair/e11-legacy-audit.ts writes <out>.closed-years.csv before the
// first repair (runbook R0); scripts/repair/e11-closed-year-compare.ts reads it after the last one (R9).
//
// Per closed year both figures are compared: the balance per account as it was in the file, and the
// balance at the close, which only moves when the history of the ledger rows was rewritten. A year whose
// closed_at is no longer the one in the file was reopened in between (a reopen clears it, a new close
// sets another): it is reported apart and never fails the comparison, because its figures may move.

import { writeFileSync } from 'node:fs';
import { parse } from 'csv-parse/sync';
import { Prisma } from '@prisma/client';
import { csvCell } from '../../utils/csv';
import { missingColumns } from '../purchasing/purchaseAudit';
import {
  accountDifferences, accountsHash, snapshotHash, takeClosedYearSnapshot, totalOf,
  type AccountDifference, type ClosedYearSnapshot, type SnapshotAccount, type SnapshotYear,
} from './legacyClosedYears';
import type { Tx } from './legacyAuditTypes';

const COLUMNS = ['row', 'at', 'fiscal_year_id', 'fiscal_year', 'account_id', 'account_number', 'debit', 'credit', 'sha256'] as const;
type FileRow = Record<(typeof COLUMNS)[number], string>;

type Basis = 'now' | 'at-close';

/** One `run` row with the hash of the whole file, then per year and basis a `year-` row with its hash and one row per account. */
export function closedYearSnapshotCsv(s: ClosedYearSnapshot): string {
  // Amounts are plain numbers from here, so a negative one skips the formula guard of csvCell.
  const line = (r: Partial<FileRow>) => COLUMNS.map((c) => (c === 'debit' || c === 'credit' ? r[c] ?? '' : csvCell(r[c]))).join(',');
  const side = (y: SnapshotYear, basis: Basis, accounts: readonly SnapshotAccount[]): string[] => [
    line({
      row: `year-${basis}`, at: y.closedAt ?? '', fiscal_year_id: y.fiscalYearId, fiscal_year: y.fiscalYear,
      debit: totalOf(accounts, 'debit').toFixed(2), credit: totalOf(accounts, 'credit').toFixed(2), sha256: accountsHash(accounts),
    }),
    ...accounts.map((a) => line({
      row: `account-${basis}`, fiscal_year_id: y.fiscalYearId, fiscal_year: y.fiscalYear,
      account_id: a.accountId, account_number: a.accountNumber, debit: a.debit.toFixed(2), credit: a.credit.toFixed(2),
    })),
  ];
  const rows = s.years.flatMap((y) => [...side(y, 'now', y.now), ...(y.atClose ? side(y, 'at-close', y.atClose) : [])]);
  return `${[COLUMNS.join(','), line({ row: 'run', at: s.takenAt, sha256: snapshotHash(s) }), ...rows].join('\n')}\n`;
}

/**
 * Writes the snapshot next to the audit's CSV and returns its path. Never over an existing file: that one may be
 * the R0 snapshot, and a comparison with a later state would call a changed year identical.
 */
export function writeClosedYearSnapshot(out: string, s: ClosedYearSnapshot): string {
  const file = `${out}.closed-years.csv`;
  try {
    writeFileSync(file, closedYearSnapshotCsv(s), { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw new Error(`${file} already exists and is not overwritten, it may be the snapshot of the first run (R0): use another --out`);
  }
  return file;
}

/** Reads the file back; refuses one that is not a snapshot, or whose rows no longer match its hash. */
export function parseClosedYearSnapshot(text: string): ClosedYearSnapshot {
  const rows = parse(text, { columns: true, bom: true, skip_empty_lines: true }) as FileRow[];
  const run = rows.find((r) => r.row === 'run');
  if (!run || COLUMNS.some((c) => run[c] === undefined)) throw new Error('Not a closed-year snapshot (expected the <out>.closed-years.csv of e11-legacy-audit)');
  const accounts = (yearId: string, basis: Basis): SnapshotAccount[] => rows
    .filter((r) => r.row === `account-${basis}` && r.fiscal_year_id === yearId)
    .map((r) => ({ accountId: r.account_id, accountNumber: r.account_number, debit: new Prisma.Decimal(r.debit), credit: new Prisma.Decimal(r.credit) }));
  const years = rows.filter((r) => r.row === 'year-now').map((r): SnapshotYear => ({
    fiscalYearId: r.fiscal_year_id, fiscalYear: r.fiscal_year, closedAt: r.at || null, now: accounts(r.fiscal_year_id, 'now'),
    atClose: rows.some((v) => v.row === 'year-at-close' && v.fiscal_year_id === r.fiscal_year_id) ? accounts(r.fiscal_year_id, 'at-close') : null,
  }));
  const snapshot = { takenAt: run.at, years };
  if (snapshotHash(snapshot) !== run.sha256) throw new Error('The closed-year snapshot does not match its own hash: it was edited or is incomplete');
  return snapshot;
}

export interface YearReopening {
  fiscalYearId: string;
  at: string;
  reason: string | null;
}

/**
 *   identical     closed all along, same balances
 *   changed       closed all along, but a balance (or the year itself) is no longer the one in the file
 *   reopened      reopened since the file was written, closed again or not
 *   closed-since  closed since the file was written, so there is nothing to compare
 */
export type YearVerdict = 'identical' | 'changed' | 'reopened' | 'closed-since';

export interface YearComparison {
  fiscalYearId: string;
  fiscalYear: string;
  verdict: YearVerdict;
  note: string;
  now: AccountDifference[];
  atClose: AccountDifference[];
}

/** Pure: each year of `before` against `after` (which also holds the years of `before` that are open now). */
export function compareClosedYears(before: ClosedYearSnapshot, after: ClosedYearSnapshot, reopenings: readonly YearReopening[]): YearComparison[] {
  const afterOf = new Map(after.years.map((y) => [y.fiscalYearId, y]));
  const known = new Set(before.years.map((y) => y.fiscalYearId));
  if (before.years.length > 0 && !before.years.some((y) => afterOf.has(y.fiscalYearId))) {
    throw new Error('None of the fiscal years in the snapshot exist here: it was taken from another database');
  }
  const compared = before.years.map((was): YearComparison => {
    const id = { fiscalYearId: was.fiscalYearId, fiscalYear: was.fiscalYear };
    const is = afterOf.get(was.fiscalYearId);
    if (!is) return { ...id, verdict: 'changed', note: 'the fiscal year no longer exists', now: accountDifferences(was.now, []), atClose: [] };
    const now = accountDifferences(was.now, is.now);
    const events = reopenings.filter((r) => r.fiscalYearId === was.fiscalYearId);
    if (events.length > 0 || is.closedAt !== was.closedAt) {
      const why = events.map((e) => `${e.at} (${e.reason ?? 'no reason'})`).join('; ') || 'closed_at differs, no reopen event recorded';
      return { ...id, verdict: 'reopened', note: `reopened: ${why}; ${is.closedAt ? `closed again ${is.closedAt}` : 'open now'}`, now, atClose: [] };
    }
    const atClose = accountDifferences(was.atClose ?? [], is.atClose ?? []);
    const drift = is.atClose ? accountDifferences(is.atClose, is.now).length : null;
    return {
      ...id, verdict: now.length + atClose.length > 0 ? 'changed' : 'identical', now, atClose,
      note: drift === null ? 'balance at close not known' : `${drift} account(s) differ from the balance at close`,
    };
  });
  const added = after.years.filter((y) => !known.has(y.fiscalYearId)).map((y): YearComparison =>
    ({ fiscalYearId: y.fiscalYearId, fiscalYear: y.fiscalYear, verdict: 'closed-since', note: `closed ${y.closedAt ?? '(no date)'}`, now: [], atClose: [] }));
  return [...compared, ...added];
}

/** Takes the snapshot again in the caller's transaction and compares it with the file. */
export async function compareWithSnapshot(tx: Tx, before: ClosedYearSnapshot): Promise<YearComparison[]> {
  const ids = before.years.map((y) => y.fiscalYearId);
  const after = await takeClosedYearSnapshot(tx, ids);
  const recorded = (await missingColumns(tx, [{ table: 'fiscal_year_events', column: 'action' }])).length === 0;
  const events = recorded
    ? await tx.fiscalYearEvent.findMany({
      where: { action: 'reopen', fiscalYearId: { in: ids }, createdAt: { gt: new Date(before.takenAt) } }, orderBy: { createdAt: 'asc' },
      select: { fiscalYearId: true, createdAt: true, reason: true },
    })
    : [];
  return compareClosedYears(before, after, events.map((e) => ({ fiscalYearId: e.fiscalYearId, at: e.createdAt.toISOString(), reason: e.reason })));
}

/** 1 when a year that stayed closed since the file was written has changed, else 0. */
export const comparisonExitCode = (years: readonly YearComparison[]): 0 | 1 => (years.some((y) => y.verdict === 'changed') ? 1 : 0);

/** Command line of the comparison: --before <snapshot.csv>, nothing else. */
export function parseClosedYearCompareArgs(argv: readonly string[]): { before: string } {
  const [flag, file, ...rest] = argv;
  if (flag !== '--before' || !file || file.startsWith('--') || rest.length > 0) {
    throw new Error('Usage: e11-closed-year-compare --before <out>.closed-years.csv');
  }
  return { before: file };
}
