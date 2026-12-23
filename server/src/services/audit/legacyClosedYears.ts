// Closed fiscal years in the audit of old ledger data (plan step 11, PR-11.0a; E1-R1, successMetrics #4):
//   takeClosedYearSnapshot  per closed year, debit and credit per account as the ledger holds them now
//                           and as they stood when the year was closed; the file and the comparison
//                           over it are in legacyClosedYearCompare.ts
//   closedYearChanges       the journals and ledger rows behind a difference between the two
// A ledger row belongs to a closed year when it is stamped with the year or its business day lies in
// it (the reports read by day), so a repair cannot change a closed year through either door. A row that
// disagrees between the two is therefore counted in both years.
//
// At close = rows written up to closed_at, with the rows of a journal cancelled later still counted. A
// cancelled row has no cancel date of its own; when its journal has none either it is taken as cancelled
// before the close, and closedYearChanges counts those rows (cancelled-rows-undated).

import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { businessDay } from '../../utils/periodGuard';
import { findCancelsAfterClose } from './legacyClosedYearCancels';
import { finding, loadAuditYears, yearOn, type AuditYear, type LegacyFinding, type Tx } from './legacyAuditTypes';

const ZERO = new Prisma.Decimal(0);

export interface SnapshotAccount {
  accountId: string;
  accountNumber: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
}

export interface SnapshotYear {
  fiscalYearId: string;
  fiscalYear: string;
  /** ISO instant, or null: an open year, or one closed before the close was dated. */
  closedAt: string | null;
  now: SnapshotAccount[];
  /** Null without closedAt. */
  atClose: SnapshotAccount[] | null;
}

export interface ClosedYearSnapshot {
  /** ISO instant the figures were read (the start of the transaction). */
  takenAt: string;
  years: SnapshotYear[];
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** sha256 of the accounts of one year, by account id, so a renamed or renumbered account keeps the hash. */
export function accountsHash(accounts: readonly SnapshotAccount[]): string {
  const lines = accounts.map((a) => `${a.accountId}|${a.debit.toFixed(2)}|${a.credit.toFixed(2)}`);
  return sha256([...lines].sort().join('\n'));
}

/** sha256 over every year of a snapshot: a file that lost a row no longer matches it. */
export function snapshotHash(s: ClosedYearSnapshot): string {
  return sha256([s.takenAt, ...s.years.map((y) =>
    `${y.fiscalYearId}|${y.closedAt ?? ''}|${accountsHash(y.now)}|${y.atClose ? accountsHash(y.atClose) : ''}`)].join('\n'));
}

export const totalOf = (accounts: readonly SnapshotAccount[], side: 'debit' | 'credit'): Prisma.Decimal =>
  accounts.reduce((s, a) => s.add(a[side]), ZERO);

/** Ledger rows (alias `ale`) of a year: stamped with it, or dated in it. */
const inYear = (y: AuditYear): Prisma.Sql => Prisma.sql`(ale.fiscal_year_id = ${y.id} OR (ale.date >= ${y.gte} AND ale.date < ${y.lt}))`;

export function yearSnapshotSql(y: AuditYear): Prisma.Sql {
  const now = Prisma.sql`FILTER (WHERE NOT ale.is_cancelled)`;
  const atClose = Prisma.sql`FILTER (WHERE ale.created_at <= fy.closed_at AND (NOT ale.is_cancelled OR je.cancelled_at > fy.closed_at))`;
  return Prisma.sql`
    SELECT ale.account_id AS "accountId", a."accountNumber" AS "accountNumber",
           COALESCE(SUM(ale.debit) ${now}, 0)::text AS "debitNow", COALESCE(SUM(ale.credit) ${now}, 0)::text AS "creditNow",
           COALESCE(SUM(ale.debit) ${atClose}, 0)::text AS "debitClose", COALESCE(SUM(ale.credit) ${atClose}, 0)::text AS "creditClose"
      FROM accounting_ledger_entries ale
      JOIN accounts a ON a.id = ale.account_id
      JOIN fiscal_years fy ON fy.id = ${y.id}
      LEFT JOIN journal_entries je ON ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
     WHERE ${inYear(y)}
     GROUP BY ale.account_id, a."accountNumber"
     ORDER BY a."accountNumber", ale.account_id`;
}

interface SnapshotRow { accountId: string; accountNumber: string; debitNow: string; creditNow: string; debitClose: string; creditClose: string }

/** Closed years, oldest first, and the years of `alsoYears` that are open now (the comparison shows what a reopened one holds). */
export async function takeClosedYearSnapshot(tx: Tx, alsoYears: readonly string[] = []): Promise<ClosedYearSnapshot> {
  const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT now() AS at`;
  const chosen = (await loadAuditYears(tx)).filter((y) => y.isClosed || alsoYears.includes(y.id)).reverse();
  const years: SnapshotYear[] = [];
  for (const y of chosen) {
    const rows = await tx.$queryRaw<SnapshotRow[]>(yearSnapshotSql(y));
    const pick = (debit: 'debitNow' | 'debitClose', credit: 'creditNow' | 'creditClose'): SnapshotAccount[] => rows
      .map((r) => ({ accountId: r.accountId, accountNumber: r.accountNumber, debit: new Prisma.Decimal(r[debit]), credit: new Prisma.Decimal(r[credit]) }))
      .filter((a) => !a.debit.isZero() || !a.credit.isZero());
    years.push({
      fiscalYearId: y.id, fiscalYear: y.name, closedAt: y.closedAt?.toISOString() ?? null,
      now: pick('debitNow', 'creditNow'), atClose: y.closedAt ? pick('debitClose', 'creditClose') : null,
    });
  }
  return { takenAt: clock!.at.toISOString(), years };
}

export interface AccountDifference {
  accountId: string;
  accountNumber: string;
  before: { debit: Prisma.Decimal; credit: Prisma.Decimal };
  after: { debit: Prisma.Decimal; credit: Prisma.Decimal };
}

/** Accounts whose debit or credit differs between two sides; an account missing on one side counts as 0. */
export function accountDifferences(before: readonly SnapshotAccount[], after: readonly SnapshotAccount[]): AccountDifference[] {
  const none = { debit: ZERO, credit: ZERO };
  const [was, is] = [new Map(before.map((a) => [a.accountId, a])), new Map(after.map((a) => [a.accountId, a]))];
  return [...new Map([...was, ...is]).values()]
    .map(({ accountId, accountNumber }) => ({ accountId, accountNumber, before: was.get(accountId) ?? none, after: is.get(accountId) ?? none }))
    .filter((d) => !d.before.debit.eq(d.after.debit) || !d.before.credit.eq(d.after.credit))
    .sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
}

export const describeDifference = (d: AccountDifference): string =>
  `debit ${d.before.debit.toFixed(2)} -> ${d.after.debit.toFixed(2)}, credit ${d.before.credit.toFixed(2)} -> ${d.after.credit.toFixed(2)}`;

/** closed-year-snapshot: totals and hash per year, now and at close, then each account that moved since the close. */
export function snapshotFindings(snapshot: ClosedYearSnapshot): LegacyFinding[] {
  return snapshot.years.flatMap((y) => {
    const base = { key: y.fiscalYearId, document: y.fiscalYear, fiscalYear: y.fiscalYear, date: y.closedAt ? businessDayOf(new Date(y.closedAt)) : null };
    const side = (cause: string, accounts: readonly SnapshotAccount[]) => finding(cause, {
      ...base, count: accounts.length, amount: totalOf(accounts, 'debit').toFixed(2),
      detail: `account(s), debit ${totalOf(accounts, 'debit').toFixed(2)}, credit ${totalOf(accounts, 'credit').toFixed(2)}, sha256 ${accountsHash(accounts)}`,
    });
    if (!y.atClose) return [side('year-now', y.now), finding('closed-without-date', { ...base, detail: 'closed_at is empty: the balance at close is not known' })];
    return [
      side('year-now', y.now), side('year-at-close', y.atClose),
      ...accountDifferences(y.atClose, y.now).map((d) => finding('account-changed-since-close', {
        ...base, key: `${y.fiscalYearId}/${d.accountId}`, document: d.accountNumber,
        amount: d.after.debit.sub(d.after.credit).sub(d.before.debit).add(d.before.credit).toFixed(2), detail: describeDifference(d),
      })),
    ];
  });
}

interface JournalRow {
  id: string; number: string; date: Date; status: string; source: string | null; createdAt: Date; yearId: string; yearName: string;
  createdLate: boolean; debit: string; profit: string;
}

/** Journals written after the close that touch the year (stamp, day or a ledger row), and those of another year cancelled after it. */
export function lateJournalsSql(y: AuditYear): Prisma.Sql {
  return Prisma.sql`
    SELECT je.id, je.entry_number AS number, je.date, je.status::text AS status, je.source_type::text AS source, je.created_at AS "createdAt",
           own.id AS "yearId", own.name AS "yearName", (je.created_at > fy.closed_at) AS "createdLate",
           COALESCE(SUM(ji.debit), 0)::text AS debit,
           COALESCE(SUM(ji.credit - ji.debit) FILTER (WHERE a."rootType"::text IN ('REVENUE', 'EXPENSE')), 0)::text AS profit
      FROM journal_entries je
      JOIN fiscal_years fy ON fy.id = ${y.id}
      JOIN fiscal_years own ON own.id = je.fiscal_year_id
      LEFT JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
      LEFT JOIN accounts a ON a.id = ji.account_id
     WHERE (je.created_at > fy.closed_at OR (je.cancelled_at > fy.closed_at AND je.status = 'Cancelled' AND je.fiscal_year_id <> fy.id))
       AND (je.fiscal_year_id = fy.id OR (je.date >= ${y.gte} AND je.date < ${y.lt})
            OR EXISTS (SELECT 1 FROM accounting_ledger_entries ale
                        WHERE ale.reference_type = 'JournalEntry' AND ale.reference_id = je.id AND ale.fiscal_year_id = fy.id))
     GROUP BY je.id, own.id, fy.closed_at
     ORDER BY je.created_at, je.entry_number`;
}

/** Ledger rows of the year written after the close, per document; cancelled rows nothing dates, as one row with an empty reference. */
export function lateLedgerSql(y: AuditYear): Prisma.Sql {
  return Prisma.sql`
    SELECT ale.reference_type AS type, ale.reference_id AS id, je.entry_number AS number, MIN(ale.date) AS date, COUNT(*)::int AS n, SUM(ale.debit)::text AS debit
      FROM accounting_ledger_entries ale
      JOIN fiscal_years fy ON fy.id = ${y.id}
      LEFT JOIN journal_entries je ON ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
     WHERE ${inYear(y)} AND ale.created_at > fy.closed_at
     GROUP BY ale.reference_type, ale.reference_id, je.entry_number
    UNION ALL
    SELECT NULL, NULL, NULL, NULL, COUNT(*)::int, SUM(ale.debit)::text
      FROM accounting_ledger_entries ale
      JOIN fiscal_years fy ON fy.id = ${y.id}
      LEFT JOIN journal_entries je ON ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
     WHERE ${inYear(y)} AND ale.is_cancelled AND ale.created_at <= fy.closed_at AND je.cancelled_at IS NULL
    HAVING COUNT(*) > 0
     ORDER BY 3, 2`;
}

interface LedgerRow { type: string | null; id: string | null; number: string | null; date: Date | null; n: number; debit: string }

function journalFinding(y: AuditYear, j: JournalRow, years: readonly AuditYear[]): LegacyFinding {
  const own = yearOn(years, j.date);
  const base = { key: j.id, document: j.number, date: businessDay(j.date), fiscalYear: y.name, amount: j.debit };
  const facts = `${j.status}, source ${j.source ?? 'unknown'}, booked to ${j.yearName}`;
  if (!j.createdLate) return finding('cancelled-after-close', { ...base, detail: facts });
  // Question #5: only reported; its profit or loss landed in a year that was already closed.
  if (j.status === 'Submitted' && j.yearId === y.id && own && !own.isClosed) {
    return finding('post-close-misbooked', { ...base, detail: `${facts}; dated in open year ${own.name}, profit effect ${j.profit} in the closed year` });
  }
  return finding('created-after-close', { ...base, detail: `${facts}; created ${j.createdAt.toISOString()}` });
}

/** closed-year-changes: what was written or cancelled in a closed year after its close, per journal or document. */
export async function closedYearChanges(tx: Tx): Promise<LegacyFinding[]> {
  const years = await loadAuditYears(tx);
  const cancels = (await findCancelsAfterClose(tx)).rows;
  const out: LegacyFinding[] = [];
  for (const y of years.filter((v) => v.isClosed && v.closedAt).reverse()) {
    const journals = await tx.$queryRaw<JournalRow[]>(lateJournalsSql(y));
    const written = new Set(journals.filter((j) => j.createdLate).map((j) => j.id));
    out.push(...journals.map((j) => journalFinding(y, j, years)));
    out.push(...cancels.filter((c) => c.fiscalYearId === y.id && !written.has(c.id)).map((c) => finding('cancelled-after-close', {
      key: c.id, document: c.entryNumber, date: businessDay(c.date), fiscalYear: y.name, amount: c.totalDebit,
      detail: `Cancelled, source ${c.sourceType ?? 'unknown'}, booked to ${c.fiscalYear}; cancelled ${c.cancelledAt.toISOString()}`,
    })));
    for (const r of await tx.$queryRaw<LedgerRow[]>(lateLedgerSql(y))) {
      if (r.id === null) {
        out.push(finding('cancelled-rows-undated', { key: y.id, fiscalYear: y.name, count: r.n, amount: r.debit,
          detail: 'cancelled ledger row(s) without a cancel date; taken as cancelled before the close' }));
      } else if (!written.has(r.id)) {
        out.push(finding('ledger-created-after-close', { key: r.id, document: r.number ?? r.type ?? '', date: r.date && businessDay(r.date), fiscalYear: y.name,
          count: r.n, amount: r.debit, detail: `ledger row(s) of an older ${r.type}` }));
      }
    }
  }
  return out;
}
