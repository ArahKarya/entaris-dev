// The one ledger query module (plan step 9 §2.2; E2-R17, R18, R20, R21, R23, R24). Every report
// figure that is a balance or a movement is read here from the active ledger rows
// (accounting_ledger_entries.is_cancelled = false): one SQL GROUP BY per call, no take, Decimal
// throughout. Reports never read the stored accounts.balance and never aggregate ledger rows
// themselves (guard __tests__/ledgerReaders.test.ts); new report code calls these functions.
//
// Days are business days, 'YYYY-MM-DD' in the business time zone (utils/businessDate.ts). An as-of
// day and both ends of a range are inclusive: a row dated 23:30 WIB on 31 March belongs to 31 March.
// A range end left out is unbounded; a start left out means "from the first row" (opening = 0).
//
// excludeSourceTypes drops the rows of journals with that source (journal_entries.source_type, via
// reference_type 'JournalEntry'). FY_CLOSE means every close journal by the one rule of
// services/ledger/closeJournals.ts (tagged FY_CLOSE or numbered CLOSE-...). Any other journal without
// a source and a ledger row not written by a journal are never dropped.
import { Prisma, type JournalSourceType, type RootType } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { computeImpactDecimal } from '../../utils/accountBalance';
import { businessDayOf, businessDayRange, sqlBusinessTs, startOfBusinessDay } from '../../utils/businessDate';
import { ACCOUNT_NOT_FOUND } from './accountGuard';
import { closeJournalSql } from './closeJournals';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account'>;
type Decimal = Prisma.Decimal;

/** Business day, 'YYYY-MM-DD'. */
export type Day = string;

export interface LedgerFilter {
  /** Default every account; an empty list matches nothing. */
  accountIds?: readonly string[];
  /**
   * Leaves out the rows of documents (same reference_type and reference_id, i.e. one journal) whose
   * every active row is on these accounts, e.g. the cash ids = a transfer between cash accounts.
   * Empty or missing: nothing left out.
   */
  excludeDocumentsOnlyOn?: readonly string[];
  /** Journal sources left out, e.g. ['OPENING'] for cash flow. */
  excludeSourceTypes?: readonly JournalSourceType[];
  /**
   * Leaves out the rows booked to a closed year: what an income or expense account still holds, as in
   * coa/accountStructure.ts, since the close moved the rest to retained earnings.
   */
  openYearsOnly?: boolean;
  /** Default every row, with or without a party; an empty list matches nothing. */
  partyIds?: readonly string[];
  /**
   * Only the rows of documents (same reference_type and reference_id, i.e. one journal) that also
   * have an active row on an account of EVERY set, e.g. [cashIds] = all lines of the cash journals
   * (cash flow, E2-R20). An empty set matches nothing.
   */
  inDocumentsTouching?: ReadonlyArray<readonly string[]>;
  /** Only the rows of these journals (journal entry ids); an empty list matches nothing. */
  journalIds?: readonly string[];
}

/** Inclusive business days; a missing end is unbounded, a missing start counts from the first row. */
export interface DayRange {
  start?: Day;
  end?: Day;
}

/** Debit and credit totals, and the balance signed by the account's root type (computeImpact). */
export interface Signed {
  debit: Decimal;
  credit: Decimal;
  balance: Decimal;
}

export interface Movement {
  debit: Decimal;
  credit: Decimal;
}

export interface TrialRow {
  rootType: RootType;
  /** Before the range start. */
  opening: Signed;
  /** Inside the range. */
  debit: Decimal;
  credit: Decimal;
  /** Opening plus the range. */
  closing: Signed;
}

export const REPORT_DAY_INVALID = 'REPORT_DAY_INVALID';
export const REPORT_RANGE_INVALID = 'REPORT_RANGE_INVALID';
export const LEDGER_CURSOR_INVALID = 'LEDGER_CURSOR_INVALID';
export const LEDGER_PARTY_MIXED_ROOT_TYPES = 'LEDGER_PARTY_MIXED_ROOT_TYPES';

/** Most lines ledgerLines returns per page; a larger limit is lowered to this. */
export const LEDGER_PAGE_MAX = 5000;

const ZERO = new Prisma.Decimal(0);
const dec = (v: unknown): Decimal => new Prisma.Decimal(v == null ? 0 : String(v));

function assertDay(day: Day): void {
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00.000Z`))
    && new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) === day;
  if (!valid) throw new BusinessError(`Tanggal laporan tidak valid: ${day}.`, REPORT_DAY_INVALID);
}

/** Instant bounds of a day range: gte = start 00:00, lt = the day after end 00:00 (business time). */
export function rangeBounds(range: DayRange): { gte?: Date; lt?: Date } {
  if (range.start !== undefined) assertDay(range.start);
  if (range.end !== undefined) assertDay(range.end);
  if (range.start !== undefined && range.end !== undefined && range.start > range.end) {
    throw new BusinessError(
      `Tanggal awal laporan (${range.start}) sesudah tanggal akhir (${range.end}).`,
      REPORT_RANGE_INVALID,
    );
  }
  return {
    gte: range.start !== undefined ? startOfBusinessDay(range.start) : undefined,
    lt: range.end !== undefined ? businessDayRange(range.end).lt : undefined,
  };
}

function asOfLt(asOf: Day): Date {
  assertDay(asOf);
  return businessDayRange(asOf).lt;
}

/** The row scope every query shares: active rows, the filter, and extra predicates. */
export function scopeSql(f: LedgerFilter = {}, extra: readonly Prisma.Sql[] = []): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`ale.is_cancelled = false`];
  if (f.accountIds) {
    parts.push(f.accountIds.length > 0 ? Prisma.sql`ale.account_id IN (${Prisma.join([...f.accountIds])})` : Prisma.sql`false`);
  }
  if (f.openYearsOnly) parts.push(Prisma.sql`ale.fiscal_year_id IN (SELECT id FROM fiscal_years WHERE is_closed = false)`);
  if (f.excludeDocumentsOnlyOn && f.excludeDocumentsOnlyOn.length > 0) {
    parts.push(Prisma.sql`EXISTS (
      SELECT 1 FROM accounting_ledger_entries doc
      WHERE doc.reference_type = ale.reference_type AND doc.reference_id = ale.reference_id
        AND doc.is_cancelled = false AND doc.account_id NOT IN (${Prisma.join([...f.excludeDocumentsOnlyOn])}))`);
  }
  if (f.partyIds) {
    parts.push(f.partyIds.length > 0 ? Prisma.sql`ale.party_id IN (${Prisma.join([...f.partyIds])})` : Prisma.sql`false`);
  }
  if (f.excludeSourceTypes && f.excludeSourceTypes.length > 0) {
    // FY_CLOSE uses the one close-journal rule (closeJournals.ts), so untagged CLOSE- journals go too.
    const others = f.excludeSourceTypes.filter((t) => t !== 'FY_CLOSE');
    const matches: Prisma.Sql[] = [];
    if (others.length > 0) matches.push(Prisma.sql`je.source_type::text IN (${Prisma.join(others)})`);
    if (others.length < f.excludeSourceTypes.length) matches.push(closeJournalSql);
    parts.push(Prisma.sql`NOT EXISTS (
      SELECT 1 FROM journal_entries je
      WHERE ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
        AND (${Prisma.join(matches, ' OR ')}))`);
  }
  for (const ids of f.inDocumentsTouching ?? []) {
    parts.push(ids.length > 0
      ? Prisma.sql`EXISTS (
      SELECT 1 FROM accounting_ledger_entries doc
      WHERE doc.reference_type = ale.reference_type AND doc.reference_id = ale.reference_id
        AND doc.is_cancelled = false AND doc.account_id IN (${Prisma.join([...ids])}))`
      : Prisma.sql`false`);
  }
  if (f.journalIds) {
    parts.push(f.journalIds.length > 0
      ? Prisma.sql`ale.reference_type = 'JournalEntry' AND ale.reference_id IN (${Prisma.join([...f.journalIds])})`
      : Prisma.sql`false`);
  }
  return Prisma.join([...parts, ...extra], ' AND ');
}

const totalsSelect = Prisma.sql`
  ale.account_id AS "accountId", a."rootType" AS "rootType",
  COALESCE(SUM(ale.debit), 0) AS debit, COALESCE(SUM(ale.credit), 0) AS credit`;

/** Debit and credit per account of the rows in [gte, lt); balances as of a day pass only lt. */
export function movementsSql(bounds: { gte?: Date; lt?: Date }, f?: LedgerFilter): Prisma.Sql {
  const extra: Prisma.Sql[] = [];
  if (bounds.gte) extra.push(Prisma.sql`ale.date >= ${bounds.gte}`);
  if (bounds.lt) extra.push(Prisma.sql`ale.date < ${bounds.lt}`);
  return Prisma.sql`
    SELECT ${totalsSelect}
    FROM accounting_ledger_entries ale
    JOIN accounts a ON a.id = ale.account_id
    WHERE ${scopeSql(f, extra)}
    GROUP BY ale.account_id, a."rootType"`;
}

/** Opening (before gte) and range (gte..lt) debit and credit per account, in one pass. */
export function trialSql(bounds: { gte?: Date; lt?: Date }, f?: LedgerFilter): Prisma.Sql {
  const before = bounds.gte ? Prisma.sql`ale.date < ${bounds.gte}` : Prisma.sql`false`;
  const inside = bounds.gte ? Prisma.sql`ale.date >= ${bounds.gte}` : Prisma.sql`true`;
  return Prisma.sql`
    SELECT ale.account_id AS "accountId", a."rootType" AS "rootType",
      COALESCE(SUM(ale.debit) FILTER (WHERE ${before}), 0) AS "openingDebit",
      COALESCE(SUM(ale.credit) FILTER (WHERE ${before}), 0) AS "openingCredit",
      COALESCE(SUM(ale.debit) FILTER (WHERE ${inside}), 0) AS debit,
      COALESCE(SUM(ale.credit) FILTER (WHERE ${inside}), 0) AS credit
    FROM accounting_ledger_entries ale
    JOIN accounts a ON a.id = ale.account_id
    WHERE ${scopeSql(f, bounds.lt ? [Prisma.sql`ale.date < ${bounds.lt}`] : [])}
    GROUP BY ale.account_id, a."rootType"`;
}

/** Debit and credit per party and root type of the rows before `lt` (party NULL included). */
export function partyBalancesSql(lt: Date, f: LedgerFilter): Prisma.Sql {
  return Prisma.sql`
    SELECT ale.party_id AS "partyId", a."rootType" AS "rootType",
      COALESCE(SUM(ale.debit), 0) AS debit, COALESCE(SUM(ale.credit), 0) AS credit
    FROM accounting_ledger_entries ale
    JOIN accounts a ON a.id = ale.account_id
    WHERE ${scopeSql(f, [Prisma.sql`ale.date < ${lt}`])}
    GROUP BY ale.party_id, a."rootType"`;
}

interface TotalsRow {
  accountId: string;
  rootType: RootType;
  debit: unknown;
  credit: unknown;
}

const signed = (rootType: string, debit: Decimal, credit: Decimal): Signed => ({
  debit, credit, balance: computeImpactDecimal(rootType, debit, credit),
});

/**
 * Balance per account at the end of business day `asOf` (rows dated before the next day 00:00).
 * Accounts without a row are absent.
 */
export async function accountBalancesAsOf(db: Db, asOf: Day, f?: LedgerFilter): Promise<Map<string, Signed>> {
  const rows = await db.$queryRaw<TotalsRow[]>(movementsSql({ lt: asOfLt(asOf) }, f));
  return new Map(rows.map((r) => [r.accountId, signed(r.rootType, dec(r.debit), dec(r.credit))]));
}

/** Debit and credit per account inside the range. Accounts without a row are absent. */
export async function accountMovements(db: Db, range: DayRange, f?: LedgerFilter): Promise<Map<string, Movement>> {
  const rows = await db.$queryRaw<TotalsRow[]>(movementsSql(rangeBounds(range), f));
  return new Map(rows.map((r) => [r.accountId, { debit: dec(r.debit), credit: dec(r.credit) }]));
}

/**
 * Opening, range movement and closing per account (trial balance). Accounts with no row up to the
 * range end are absent.
 */
export async function accountTrial(db: Db, range: DayRange, f?: LedgerFilter): Promise<Map<string, TrialRow>> {
  const rows = await db.$queryRaw<Array<TotalsRow & { openingDebit: unknown; openingCredit: unknown }>>(
    trialSql(rangeBounds(range), f),
  );
  return new Map(rows.map((r) => {
    const opening = signed(r.rootType, dec(r.openingDebit), dec(r.openingCredit));
    const debit = dec(r.debit);
    const credit = dec(r.credit);
    const closing = signed(r.rootType, opening.debit.add(debit), opening.credit.add(credit));
    return [r.accountId, { rootType: r.rootType, opening, debit, credit, closing }];
  }));
}

/**
 * Balance per party of the given accounts at the end of `asOf`, signed by their root type
 * (receivable: debit - credit; payable or customer deposit: credit - debit). Rows without a party
 * are under the key null. Parties without a row are absent. The accounts must share one root type:
 * a receivable and a payable summed into one number is neither side nor the net, so call once per
 * side (LEDGER_PARTY_MIXED_ROOT_TYPES otherwise).
 */
export async function partyBalancesAsOf(
  db: Db,
  asOf: Day,
  accountIds: readonly string[],
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Promise<Map<string | null, Decimal>> {
  const lt = asOfLt(asOf);
  if (accountIds.length > 1) {
    const types = await db.account.findMany({ where: { id: { in: [...accountIds] } }, select: { rootType: true }, distinct: ['rootType'] });
    if (types.length > 1) {
      throw new BusinessError(
        'Saldo per pihak hanya untuk akun dengan tipe akar yang sama; hitung piutang dan hutang terpisah.',
        LEDGER_PARTY_MIXED_ROOT_TYPES,
      );
    }
  }
  const rows = await db.$queryRaw<Array<{ partyId: string | null; rootType: RootType; debit: unknown; credit: unknown }>>(
    partyBalancesSql(lt, { ...f, accountIds }),
  );
  const out = new Map<string | null, Decimal>();
  for (const r of rows) {
    const impact = computeImpactDecimal(r.rootType, dec(r.debit), dec(r.credit));
    out.set(r.partyId, (out.get(r.partyId) ?? ZERO).add(impact));
  }
  return out;
}

/**
 * The net (debit - credit) of each document (same reference_type and reference_id, i.e. one journal)
 * over the rows in scope, as a subquery with the columns reference_type, reference_id and net. For a
 * report that places whole journals by what they belong to (HPP by origin, conversion credit per
 * production run): it joins its own tables to this and never reads ledger rows itself. `extra` holds
 * more predicates on `ale`, also a correlation when the subquery is a LATERAL.
 */
export function documentNetsSql(bounds: { gte?: Date; lt?: Date }, f?: LedgerFilter, extra: readonly Prisma.Sql[] = []): Prisma.Sql {
  return Prisma.sql`
    SELECT ale.reference_type, ale.reference_id, SUM(ale.debit - ale.credit) AS net
    FROM accounting_ledger_entries ale
    WHERE ${scopeSql(f, [...rangeSql(bounds), ...extra])}
    GROUP BY ale.reference_type, ale.reference_id`;
}

/**
 * Per business day of the rows in [gte, lt): the net (debit - credit) of each document (same
 * reference_type and reference_id, e.g. one journal), then the positive nets and the negative nets
 * summed apart. Documents netting to 0 drop out.
 */
export function documentNetsByDaySql(bounds: { gte?: Date; lt?: Date }, f?: LedgerFilter): Prisma.Sql {
  return Prisma.sql`
    SELECT doc.day,
      COALESCE(SUM(doc.net) FILTER (WHERE doc.net > 0), 0) AS "netDebit",
      COALESCE(-SUM(doc.net) FILTER (WHERE doc.net < 0), 0) AS "netCredit"
    FROM (
      SELECT to_char(${sqlBusinessTs(Prisma.sql`ale.date`)}, 'YYYY-MM-DD') AS day,
        ale.reference_type, ale.reference_id, SUM(ale.debit - ale.credit) AS net
      FROM accounting_ledger_entries ale
      WHERE ${scopeSql(f, rangeSql(bounds))}
      GROUP BY 1, 2, 3
    ) doc
    WHERE doc.net <> 0
    GROUP BY doc.day
    ORDER BY doc.day`;
}

export interface DocumentNetsDay {
  day: Day;
  /** Sum of the documents whose rows net to a debit. */
  netDebit: Decimal;
  /** Sum of the documents whose rows net to a credit, positive. */
  netCredit: Decimal;
}

/**
 * Document nets per business day inside the range, in day order; days without a non-zero document
 * are absent. With accountIds = the cash accounts: cash in and out per day, a transfer between two
 * of them netting to nothing (dashboard cash widget, E2-R20).
 */
export async function documentNetsByDay(db: Db, range: DayRange, f?: LedgerFilter): Promise<DocumentNetsDay[]> {
  const rows = await db.$queryRaw<Array<{ day: Day; netDebit: unknown; netCredit: unknown }>>(
    documentNetsByDaySql(rangeBounds(range), f),
  );
  return rows.map((r) => ({ day: r.day, netDebit: dec(r.netDebit), netCredit: dec(r.netCredit) }));
}

// --- ledger lines (paged) ---

/** A line position: (date, created_at, id), the order ledgerLines reads in. */
interface LinePosition {
  date: Date;
  createdAt: Date;
  id: string;
}

export function encodeLedgerCursor(p: LinePosition): string {
  return Buffer.from(JSON.stringify([p.date.toISOString(), p.createdAt.toISOString(), p.id])).toString('base64url');
}

const CURSOR_MESSAGE = 'Penanda halaman buku besar tidak valid; muat ulang dari halaman pertama.';

export function decodeLedgerCursor(cursor: string): LinePosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new BusinessError(CURSOR_MESSAGE, LEDGER_CURSOR_INVALID);
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((v) => typeof v === 'string')) {
    throw new BusinessError(CURSOR_MESSAGE, LEDGER_CURSOR_INVALID);
  }
  const [date, createdAt, id] = parsed as [string, string, string];
  const pos = { date: new Date(date), createdAt: new Date(createdAt), id };
  if (Number.isNaN(pos.date.getTime()) || Number.isNaN(pos.createdAt.getTime()) || id === '') {
    throw new BusinessError(CURSOR_MESSAGE, LEDGER_CURSOR_INVALID);
  }
  return pos;
}

const afterPosition = (p: LinePosition) => Prisma.sql`(ale.date, ale.created_at, ale.id) > (${p.date}, ${p.createdAt}, ${p.id})`;
const upToPosition = (p: LinePosition) => Prisma.sql`(ale.date, ale.created_at, ale.id) <= (${p.date}, ${p.createdAt}, ${p.id})`;

/**
 * One account's totals for a page: before the range (opening), inside the range up to the cursor
 * (lines of earlier pages), and the whole range.
 */
export function ledgerTotalsSql(
  accountId: string,
  bounds: { gte?: Date; lt?: Date },
  cursor: LinePosition | null,
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Prisma.Sql {
  const before = bounds.gte ? Prisma.sql`ale.date < ${bounds.gte}` : Prisma.sql`false`;
  const inside = bounds.gte ? Prisma.sql`ale.date >= ${bounds.gte}` : Prisma.sql`true`;
  const earlier = cursor ? Prisma.sql`${inside} AND ${upToPosition(cursor)}` : Prisma.sql`false`;
  return Prisma.sql`
    SELECT
      COALESCE(SUM(ale.debit) FILTER (WHERE ${before}), 0) AS "openingDebit",
      COALESCE(SUM(ale.credit) FILTER (WHERE ${before}), 0) AS "openingCredit",
      COALESCE(SUM(ale.debit) FILTER (WHERE ${earlier}), 0) AS "earlierDebit",
      COALESCE(SUM(ale.credit) FILTER (WHERE ${earlier}), 0) AS "earlierCredit",
      COALESCE(SUM(ale.debit) FILTER (WHERE ${inside}), 0) AS "rangeDebit",
      COALESCE(SUM(ale.credit) FILTER (WHERE ${inside}), 0) AS "rangeCredit"
    FROM accounting_ledger_entries ale
    WHERE ${scopeSql({ ...f, accountIds: [accountId] }, bounds.lt ? [Prisma.sql`ale.date < ${bounds.lt}`] : [])}`;
}

function rangeSql(bounds: { gte?: Date; lt?: Date }): Prisma.Sql[] {
  const extra: Prisma.Sql[] = [];
  if (bounds.gte) extra.push(Prisma.sql`ale.date >= ${bounds.gte}`);
  if (bounds.lt) extra.push(Prisma.sql`ale.date < ${bounds.lt}`);
  return extra;
}

/** The line columns of the rows matching `where`, in (date, created_at, id) order, at most `take`. */
function linesSql(where: Prisma.Sql, take: number): Prisma.Sql {
  return Prisma.sql`
    SELECT ale.id, ale.date, ale.created_at AS "createdAt", ale.debit, ale.credit, ale.description,
      ale.reference_type AS "referenceType", ale.reference_id AS "referenceId", ale.party_id AS "partyId",
      p.name AS "partyName", je.entry_number AS "entryNumber", je.source_type::text AS "sourceType"
    FROM accounting_ledger_entries ale
    LEFT JOIN journal_entries je ON ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
    LEFT JOIN parties p ON p.id = ale.party_id
    WHERE ${where}
    ORDER BY ale.date, ale.created_at, ale.id
    LIMIT ${take}`;
}

/** One page of an account's lines in (date, created_at, id) order, one extra row to tell truncation. */
export function ledgerLinesSql(
  accountId: string,
  bounds: { gte?: Date; lt?: Date },
  cursor: LinePosition | null,
  limit: number,
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Prisma.Sql {
  const extra = rangeSql(bounds);
  if (cursor) extra.push(afterPosition(cursor));
  return linesSql(scopeSql({ ...f, accountIds: [accountId] }, extra), limit + 1);
}

/**
 * The first page (plus one row, to tell truncation) of each account's lines inside the range, in ONE
 * statement: a LATERAL read per account walks its (account_id, date) index and stops at the limit,
 * so a long account history is not read twice and the accounts are not queried one by one.
 */
export function ledgerFirstLinesSql(
  accountIds: readonly string[],
  bounds: { gte?: Date; lt?: Date },
  limit: number,
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Prisma.Sql {
  const where = scopeSql(f, [Prisma.sql`ale.account_id = acc.id`, ...rangeSql(bounds)]);
  return Prisma.sql`
    SELECT acc.id AS "accountId", l.*
    FROM unnest(ARRAY[${Prisma.join([...accountIds])}]::text[]) AS acc(id)
    CROSS JOIN LATERAL (${linesSql(where, limit + 1)}) l
    ORDER BY acc.id, l.date, l."createdAt", l.id`;
}

/**
 * Totals and the page's lines in ONE statement, so both read the same snapshot (under READ COMMITTED
 * two statements may not, even in one transaction): every row carries the totals, and a page with no
 * line is one row with the line columns NULL.
 */
export function ledgerPageSql(
  accountId: string,
  bounds: { gte?: Date; lt?: Date },
  cursor: LinePosition | null,
  limit: number,
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Prisma.Sql {
  return Prisma.sql`
    SELECT t.*, l.*
    FROM (${ledgerTotalsSql(accountId, bounds, cursor, f)}) t
    LEFT JOIN (${ledgerLinesSql(accountId, bounds, cursor, limit, f)}) l ON true
    ORDER BY l.date, l."createdAt", l.id`;
}

export interface LedgerLine {
  id: string;
  date: Date;
  /** Business day of `date`. */
  day: Day;
  createdAt: Date;
  debit: Decimal;
  credit: Decimal;
  /** Running balance after this line, signed by the account's root type, from the range opening. */
  balance: Decimal;
  description: string | null;
  referenceType: string;
  referenceId: string;
  partyId: string | null;
  partyName: string | null;
  /** Journal number and source when the row was written by a journal. */
  entryNumber: string | null;
  sourceType: JournalSourceType | null;
}

export interface LedgerPage {
  rootType: RootType;
  /** Balance before the range start. */
  opening: Decimal;
  /** Running balance before this page's first line (= opening on the first page). */
  pageOpening: Decimal;
  lines: LedgerLine[];
  /** Balance at the range end, whatever page this is. */
  closing: Decimal;
  /** Debit and credit of the whole range. */
  debit: Decimal;
  credit: Decimal;
  /** More lines follow; pass nextCursor for the next page. */
  truncated: boolean;
  nextCursor: string | null;
}

interface RawLine extends Omit<LedgerLine, 'debit' | 'credit' | 'balance' | 'day'> {
  debit: unknown;
  credit: unknown;
}

type TotalColumn = 'openingDebit' | 'openingCredit' | 'earlierDebit' | 'earlierCredit' | 'rangeDebit' | 'rangeCredit';
/** A ledgerPageSql row: the totals, and the line columns (NULL on the row of an empty page). */
type PageRow = Partial<RawLine> & Partial<Record<TotalColumn, unknown>>;

/** The line columns only, so the totals do not ride along on every line. */
function lineOf(r: PageRow): RawLine {
  const { id, date, createdAt, debit, credit, description, referenceType, referenceId, partyId, partyName, entryNumber, sourceType } = r;
  return {
    id: id!, date: date!, createdAt: createdAt!, debit, credit, description: description ?? null,
    referenceType: referenceType!, referenceId: referenceId!, partyId: partyId ?? null,
    partyName: partyName ?? null, entryNumber: entryNumber ?? null, sourceType: sourceType ?? null,
  };
}

const clampLimit = (limit: number) => Math.min(LEDGER_PAGE_MAX, Math.max(1, Math.floor(limit) || 1));

/** A page from its totals and the raw lines read (up to limit + 1): running balance, truncation, cursor. */
function assemblePage(
  rootType: RootType,
  totals: { opening: Decimal; pageOpening: Decimal; debit: Decimal; credit: Decimal },
  raw: readonly RawLine[],
  limit: number,
): LedgerPage {
  const truncated = raw.length > limit;
  let running = totals.pageOpening;
  const lines = raw.slice(0, limit).map((r): LedgerLine => {
    const debit = dec(r.debit);
    const credit = dec(r.credit);
    running = running.add(computeImpactDecimal(rootType, debit, credit));
    return { ...r, day: businessDayOf(r.date), debit, credit, balance: running };
  });
  const last = lines[lines.length - 1];
  return {
    rootType,
    opening: totals.opening,
    pageOpening: totals.pageOpening,
    lines,
    closing: totals.opening.add(computeImpactDecimal(rootType, totals.debit, totals.credit)),
    debit: totals.debit,
    credit: totals.credit,
    truncated,
    nextCursor: truncated && last ? encodeLedgerCursor(last) : null,
  };
}

/** An account by id, or already loaded with its root type (no second lookup). */
export type LedgerAccountRef = string | { id: string; rootType: RootType };

/**
 * One page of an account's ledger inside the range, ordered (date, created_at, id), each line with
 * its running balance from the range opening. Pages never repeat or skip a line: the cursor is the
 * last line's position. `limit` is clamped to 1..LEDGER_PAGE_MAX.
 */
export async function ledgerLines(
  db: Db,
  account: LedgerAccountRef,
  range: DayRange,
  page: { cursor?: string | null; limit: number },
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Promise<LedgerPage> {
  const bounds = rangeBounds(range);
  const cursor = page.cursor ? decodeLedgerCursor(page.cursor) : null;
  const limit = clampLimit(page.limit);
  const accountId = typeof account === 'string' ? account : account.id;
  const rootType = typeof account === 'string'
    ? (await db.account.findUnique({ where: { id: accountId }, select: { rootType: true } }))?.rootType
    : account.rootType;
  if (!rootType) throw new BusinessError('Akun tidak ditemukan.', ACCOUNT_NOT_FOUND);

  const rows = await db.$queryRaw<PageRow[]>(ledgerPageSql(accountId, bounds, cursor, limit, f));
  const totals = rows[0];
  const impact = (debit: unknown, credit: unknown) => computeImpactDecimal(rootType, dec(debit), dec(credit));
  const opening = impact(totals?.openingDebit, totals?.openingCredit);
  return assemblePage(rootType, {
    opening,
    pageOpening: opening.add(impact(totals?.earlierDebit, totals?.earlierCredit)),
    debit: dec(totals?.rangeDebit),
    credit: dec(totals?.rangeCredit),
  }, rows.filter((r) => r.id != null).map(lineOf), limit);
}

/**
 * The first page of each account's ledger inside the range, in one statement for all of them
 * (ledger book). Opening, range totals and root type come from `trial`, the accountTrial rows of the
 * same range and filter: the caller reads both in ONE snapshot (a RepeatableRead transaction), so a
 * page's closing always meets its running balance. Accounts absent from `trial` are skipped.
 */
export async function ledgerFirstPages(
  db: Db,
  range: DayRange,
  trial: ReadonlyMap<string, TrialRow>,
  limit: number,
  f: Omit<LedgerFilter, 'accountIds'> = {},
): Promise<Map<string, LedgerPage>> {
  const bounds = rangeBounds(range);
  const take = clampLimit(limit);
  const ids = [...trial.keys()];
  const byAccount = new Map<string, RawLine[]>(ids.map((id) => [id, []]));
  if (ids.length > 0) {
    const rows = await db.$queryRaw<Array<RawLine & { accountId: string }>>(ledgerFirstLinesSql(ids, bounds, take, f));
    for (const { accountId, ...line } of rows) byAccount.get(accountId)?.push(line);
  }
  return new Map([...trial].map(([id, t]) => {
    const totals = { opening: t.opening.balance, pageOpening: t.opening.balance, debit: t.debit, credit: t.credit };
    return [id, assemblePage(t.rootType, totals, byAccount.get(id) ?? [], take)];
  }));
}
