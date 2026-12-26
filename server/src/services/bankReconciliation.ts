// Bank reconciliation as of the statement date (E2-R21, plan step 9 PR-9.B1, owner decision #8).
//
// Amounts follow the bank statement: + money in, - money out. A ledger entry's amount is its net
// debit - credit, the same sign on a cash account (an asset), so the book balance here is debit -
// credit too.
//
// "Up to the statement day" = reconciliations of the same account whose statement date falls on or
// before this one's statement day (WIB), this one included, whatever their status.
// - Book balance = the account's active ledger rows up to the end of the statement day (WIB), through
//   ledgerQueries.accountBalancesAsOf. A Draft is recomputed whenever it is read or completed; a
//   Completed reconciliation keeps the figure stored when it was completed.
// - Outstanding book entries = active rows of the account up to the statement day that no statement
//   line of a reconciliation up to the statement day matches. A match in a later reconciliation
//   means the entry cleared after this statement, so it is still outstanding here. One match per
//   entry overall: index bank_reconciliation_items_matched_entry_key.
// - Unmatched statement lines = lines with no live match: never matched, or matched to an entry that
//   was voided since (the void model, #4). This reconciliation's lines, plus the carried-forward lines
//   of the earlier ones (a batched deposit, a fee booked later, the opening position of the first
//   reconciliation): they stay reconciling items until the book side clears them.
// - Difference = statement balance - (book balance + unmatched statement lines - outstanding book
//   entries). Complete only at exactly 0.00.
// - A match needs the statement amount to equal the entry's net exactly and the entry dated on or
//   before the statement day.
// Every ledger read here goes through ledgerQueries.scopeSql (the shared active-row scope; pinned by
// __tests__/ledgerReaders.test.ts).
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessDayOf, businessDayRange, businessToday } from '../utils/businessDate';
import { accountBalancesAsOf, decodeLedgerCursor, encodeLedgerCursor, scopeSql, type Day } from './ledger/ledgerQueries';

type Decimal = Prisma.Decimal;
type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account'>;
type Tx = Prisma.TransactionClient;

export const RECON_STATEMENT_DATE_INVALID = 'RECON_STATEMENT_DATE_INVALID';
export const RECON_AMOUNT_MISMATCH = 'RECON_AMOUNT_MISMATCH';
export const RECON_ENTRY_AFTER_STATEMENT = 'RECON_ENTRY_AFTER_STATEMENT';
export const RECON_ENTRY_ALREADY_MATCHED = 'RECON_ENTRY_ALREADY_MATCHED';
export const RECON_NOT_BALANCED = 'RECON_NOT_BALANCED';
export const RECON_ITEM_MATCHED = 'RECON_ITEM_MATCHED';
export const RECON_ITEM_NOT_FOUND = 'RECON_ITEM_NOT_FOUND';

/** Unmatched book entries per page of GET /reconciliation/:id (the old fixed list had 200). */
export const RECON_ENTRY_PAGE_DEFAULT = 200;
export const RECON_ENTRY_PAGE_MAX = 1000;

const ZERO = new Prisma.Decimal(0);
const dec = (v: unknown): Decimal => new Prisma.Decimal(v == null ? 0 : String(v));
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T/;

const ALREADY_MATCHED_MESSAGE = 'Entri buku ini sudah dicocokkan di rekonsiliasi lain. Lepas pencocokan itu dulu.';

/** The statement date as stored: a plain YYYY-MM-DD keeps the old UTC-midnight form; else an ISO instant. */
export function parseStatementDate(value: string): Date {
  const day = ISO_DAY.test(value);
  const date = day || ISO_INSTANT.test(value) ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime()) || (day && date.toISOString().slice(0, 10) !== value)) {
    throw new BusinessError(`Tanggal rekening koran tidak valid: ${value}.`, RECON_STATEMENT_DATE_INVALID);
  }
  return date;
}

/** The business day (WIB) a stored statement date falls on. */
export function statementDayOf(statementDate: Date): Day {
  return businessDayOf(statementDate);
}

/** Net debit - credit of the account's active ledger rows up to the end of `day`. */
export async function bookBalanceAsOf(db: Db, accountId: string, day: Day): Promise<Decimal> {
  const row = (await accountBalancesAsOf(db, day, { accountIds: [accountId] })).get(accountId);
  return row ? row.debit.sub(row.credit) : ZERO;
}

/** Each account's net debit - credit today, from the ledger (the legacy `account.balance` field). */
export async function ledgerBalancesToday(db: Db, accountIds: readonly string[]): Promise<Map<string, Decimal>> {
  const ids = [...new Set(accountIds)];
  if (ids.length === 0) return new Map();
  const rows = await accountBalancesAsOf(db, businessToday(), { accountIds: ids });
  return new Map(ids.map((id) => {
    const r = rows.get(id);
    return [id, r ? r.debit.sub(r.credit) : ZERO];
  }));
}

/** Not matched by a line of a reconciliation whose statement date is before `lt` (the statement day's end). */
const notClearedBySql = (lt: Date) => Prisma.sql`NOT EXISTS (
  SELECT 1 FROM bank_reconciliation_items bri JOIN bank_reconciliations br ON br.id = bri.reconciliation_id
  WHERE bri.ledger_entry_id = ale.id AND bri.is_matched AND br.statement_date < ${lt})`;

export function outstandingScope(accountId: string, day: Day, extra: readonly Prisma.Sql[] = []): Prisma.Sql {
  const { lt } = businessDayRange(day);
  return scopeSql({ accountIds: [accountId] }, [Prisma.sql`ale.date < ${lt}`, notClearedBySql(lt), ...extra]);
}

/** The line `bri` is matched to an active ledger row (not one voided since the match). */
export const liveMatchSql = Prisma.sql`(bri.is_matched AND EXISTS (
  SELECT 1 FROM accounting_ledger_entries ale WHERE ale.id = bri.ledger_entry_id AND ${scopeSql()}))`;

export interface Tally {
  count: number;
  total: Decimal;
}

/** Outstanding book entries (count and net) of the account up to the end of `day`. */
export async function outstandingBookTally(db: Db, accountId: string, day: Day): Promise<Tally> {
  const [row] = await db.$queryRaw<Array<{ n: unknown; net: unknown }>>(Prisma.sql`
    SELECT COUNT(*) AS n, COALESCE(SUM(ale.debit - ale.credit), 0) AS net
    FROM accounting_ledger_entries ale
    WHERE ${outstandingScope(accountId, day)}`);
  return { count: Number(row?.n ?? 0), total: dec(row?.net) };
}

export interface StatementTallies {
  /** This reconciliation's lines with no live match. */
  own: Tally;
  /** Lines with no live match of the account's other reconciliations up to the statement day. */
  carried: Tally;
}

/** Statement lines no active ledger entry matches: this reconciliation's, and the carried-forward ones. */
export async function unmatchedStatementTally(db: Db, rec: Pick<ReconRef, 'id' | 'accountId' | 'statementDate'>): Promise<StatementTallies> {
  const { lt } = businessDayRange(statementDayOf(rec.statementDate));
  const own = Prisma.sql`bri.reconciliation_id = ${rec.id}`;
  const [row] = await db.$queryRaw<Array<{ n: unknown; total: unknown; cn: unknown; ctotal: unknown }>>(Prisma.sql`
    SELECT COUNT(*) FILTER (WHERE ${own}) AS n,
           COALESCE(SUM(bri.statement_amount) FILTER (WHERE ${own}), 0) AS total,
           COUNT(*) FILTER (WHERE NOT ${own}) AS cn,
           COALESCE(SUM(bri.statement_amount) FILTER (WHERE NOT ${own}), 0) AS ctotal
    FROM bank_reconciliation_items bri
    JOIN bank_reconciliations br ON br.id = bri.reconciliation_id
    WHERE br.account_id = ${rec.accountId} AND (br.id = ${rec.id} OR br.statement_date < ${lt}) AND NOT ${liveMatchSql}`);
  return {
    own: { count: Number(row?.n ?? 0), total: dec(row?.total) },
    carried: { count: Number(row?.cn ?? 0), total: dec(row?.ctotal) },
  };
}

/** Ids of the reconciliation's lines matched to a ledger entry that was voided since (to unmatch). */
export async function voidedMatchItemIds(db: Db, reconciliationId: string): Promise<Set<string>> {
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT bri.id FROM bank_reconciliation_items bri
    WHERE bri.reconciliation_id = ${reconciliationId} AND bri.is_matched AND NOT ${liveMatchSql}`);
  return new Set(rows.map((r) => r.id));
}

export interface UnmatchedEntry {
  id: string;
  date: Date;
  accountId: string;
  partyId: string | null;
  debit: Decimal;
  credit: Decimal;
  referenceType: string;
  referenceId: string;
  description: string | null;
  fiscalYearId: string;
  isCancelled: boolean;
  createdAt: Date;
}

export interface UnmatchedPage {
  entries: UnmatchedEntry[];
  truncated: boolean;
  nextCursor: string | null;
}

/** Clamps a requested page size; blank or invalid means the default. */
export function entryPageLimit(value: unknown, fallback = RECON_ENTRY_PAGE_DEFAULT, max = RECON_ENTRY_PAGE_MAX): number {
  const n = Number(Array.isArray(value) ? value[0] : value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

/**
 * One page of the outstanding book entries, ordered (date, created_at, id) like the ledger; the cursor
 * is the last entry's position (ledgerQueries cursor format), so pages never repeat or skip an entry.
 */
export async function unmatchedEntries(
  db: Db,
  accountId: string,
  day: Day,
  page: { cursor?: string | null; limit: number },
): Promise<UnmatchedPage> {
  const after = page.cursor ? decodeLedgerCursor(page.cursor) : null;
  const extra = after ? [Prisma.sql`(ale.date, ale.created_at, ale.id) > (${after.date}, ${after.createdAt}, ${after.id})`] : [];
  const rows = await db.$queryRaw<UnmatchedEntry[]>(Prisma.sql`
    SELECT ale.id, ale.date, ale.account_id AS "accountId", ale.party_id AS "partyId", ale.debit, ale.credit,
           ale.reference_type AS "referenceType", ale.reference_id AS "referenceId", ale.description,
           ale.fiscal_year_id AS "fiscalYearId", ale.is_cancelled AS "isCancelled", ale.created_at AS "createdAt"
    FROM accounting_ledger_entries ale
    WHERE ${outstandingScope(accountId, day, extra)}
    ORDER BY ale.date, ale.created_at, ale.id
    LIMIT ${page.limit + 1}`);
  const truncated = rows.length > page.limit;
  const entries = rows.slice(0, page.limit).map((r) => ({ ...r, debit: dec(r.debit), credit: dec(r.credit) }));
  const last = entries[entries.length - 1];
  return { entries, truncated, nextCursor: truncated && last ? encodeLedgerCursor(last) : null };
}

/**
 * Statement balance - (book balance + unmatched statement lines - outstanding book entries); the
 * unmatched lines are this reconciliation's plus the carried-forward ones.
 */
export function reconciliationDifference(input: {
  statementBalance: Decimal;
  bookBalance: Decimal;
  unmatchedStatement: Decimal;
  outstandingBook: Decimal;
}): Decimal {
  return input.statementBalance.sub(input.bookBalance.add(input.unmatchedStatement).sub(input.outstandingBook));
}

export interface ReconciliationFigures {
  statementDay: Day;
  bookBalance: Decimal;
  outstandingBook: Tally;
  unmatchedStatement: Tally;
  carriedStatement: Tally;
  difference: Decimal;
}

interface ReconRef {
  id: string;
  accountId: string;
  statementDate: Date;
  /** Decimal, or its string / number form. */
  statementBalance: unknown;
}

/** The live figures of a Draft reconciliation as of its statement day. */
export async function draftFigures(db: Db, rec: ReconRef): Promise<ReconciliationFigures> {
  const statementDay = statementDayOf(rec.statementDate);
  const [bookBalance, outstandingBook, lines] = await Promise.all([
    bookBalanceAsOf(db, rec.accountId, statementDay),
    outstandingBookTally(db, rec.accountId, statementDay),
    unmatchedStatementTally(db, rec),
  ]);
  const difference = reconciliationDifference({
    statementBalance: dec(rec.statementBalance),
    bookBalance,
    unmatchedStatement: lines.own.total.add(lines.carried.total),
    outstandingBook: outstandingBook.total,
  });
  return { statementDay, bookBalance, outstandingBook, unmatchedStatement: lines.own, carriedStatement: lines.carried, difference };
}

/** Book balances of the Draft rows as of their statement days, one ledger query per distinct day. */
export async function draftBookBalances(
  db: Db,
  rows: ReadonlyArray<{ id: string; accountId: string; statementDate: Date; status: string }>,
): Promise<Map<string, Decimal>> {
  const drafts = rows.filter((r) => r.status === 'Draft');
  const byDay = new Map<Day, string[]>();
  for (const r of drafts) {
    const day = statementDayOf(r.statementDate);
    byDay.set(day, [...(byDay.get(day) ?? []), r.accountId]);
  }
  const balances = new Map<string, Decimal>();
  await Promise.all([...byDay].map(async ([day, accountIds]) => {
    const rowsAsOf = await accountBalancesAsOf(db, day, { accountIds: [...new Set(accountIds)] });
    for (const id of new Set(accountIds)) {
      const s = rowsAsOf.get(id);
      balances.set(`${id}|${day}`, s ? s.debit.sub(s.credit) : ZERO);
    }
  }));
  return new Map(drafts.map((r) => [r.id, balances.get(`${r.accountId}|${statementDayOf(r.statementDate)}`) ?? ZERO]));
}

// --- writes (inside the caller's transaction) ---

interface LockedRecon {
  id: string;
  accountId: string;
  statementDate: Date;
  statementBalance: unknown;
  status: string;
}

/**
 * Locks the reconciliation row so every write to one reconciliation (lines, match, unmatch, complete,
 * delete) runs one at a time and sees the status Complete left.
 */
async function lockDraft(tx: Tx, id: string, notDraft = 'Rekonsiliasi sudah selesai.'): Promise<LockedRecon> {
  const [rec] = await tx.$queryRaw<LockedRecon[]>(Prisma.sql`
    SELECT id, account_id AS "accountId", statement_date AS "statementDate", statement_balance AS "statementBalance", status
    FROM bank_reconciliations WHERE id = ${id} FOR UPDATE`);
  if (!rec) throw new BusinessError('Rekonsiliasi tidak ditemukan.');
  if (rec.status !== 'Draft') throw new BusinessError(notDraft);
  return rec;
}

export interface StatementLineInput {
  statementAmount: number;
  statementDesc?: string | null;
  statementDate?: string | null;
}

/** Adds bank statement lines to a Draft; a line date is validated like the statement date. */
export async function addStatementItemsInTx(tx: Tx, reconciliationId: string, lines: readonly StatementLineInput[]) {
  const data = lines.map((line) => ({
    reconciliationId,
    statementAmount: line.statementAmount,
    statementDesc: line.statementDesc || null,
    statementDate: line.statementDate ? parseStatementDate(line.statementDate) : null,
  }));
  await lockDraft(tx, reconciliationId);
  return tx.bankReconciliationItem.createManyAndReturn({ data });
}

/** Locks the Draft, then finds its line; a matched line (also one matched to a voided entry) is refused. */
async function lockUnmatchedLine(tx: Tx, reconciliationId: string, itemId: string) {
  await lockDraft(tx, reconciliationId);
  const item = await tx.bankReconciliationItem.findFirst({ where: { id: itemId, reconciliationId } });
  if (!item) throw new BusinessError('Item tidak ditemukan.', RECON_ITEM_NOT_FOUND, 404);
  if (item.isMatched) {
    throw new BusinessError('Baris rekening koran ini sudah dicocokkan. Batalkan pencocokannya dulu.', RECON_ITEM_MATCHED, 409);
  }
  return item;
}

/**
 * Corrects an unmatched statement line of a Draft; fields left out keep their value, null clears one.
 * `previous` keeps the old values: the audit trail records the response.
 */
export async function updateStatementItemInTx(tx: Tx, reconciliationId: string, itemId: string, patch: Partial<StatementLineInput>) {
  const { statementAmount, statementDesc, statementDate } = patch;
  const data = {
    statementAmount,
    statementDesc: statementDesc === undefined ? undefined : statementDesc || null,
    statementDate: statementDate === undefined ? undefined : statementDate ? parseStatementDate(statementDate) : null,
  };
  const old = await lockUnmatchedLine(tx, reconciliationId, itemId);
  const updated = await tx.bankReconciliationItem.update({ where: { id: itemId }, data });
  return { ...updated, previous: { statementAmount: old.statementAmount, statementDesc: old.statementDesc, statementDate: old.statementDate } };
}

/** Deletes one unmatched statement line of a Draft and returns it. */
export async function deleteStatementItemInTx(tx: Tx, reconciliationId: string, itemId: string) {
  await lockUnmatchedLine(tx, reconciliationId, itemId);
  return tx.bankReconciliationItem.delete({ where: { id: itemId } });
}

/** Deletes a Draft with its lines. */
export async function deleteDraftInTx(tx: Tx, reconciliationId: string): Promise<void> {
  await lockDraft(tx, reconciliationId, 'Hanya rekonsiliasi berstatus Draft yang dapat dihapus.');
  await tx.bankReconciliation.delete({ where: { id: reconciliationId } });
}

/** Matches one statement line to one ledger entry of the account (amount equal, dated by the statement day). */
export async function matchStatementItemInTx(tx: Tx, reconciliationId: string, itemId: string, ledgerEntryId: string) {
  const rec = await lockDraft(tx, reconciliationId);
  const item = await tx.bankReconciliationItem.findFirst({ where: { id: itemId, reconciliationId } });
  if (!item) throw new BusinessError('Item tidak ditemukan.');
  if (item.isMatched) throw new BusinessError('Item sudah dicocokkan.');

  const entry = await tx.accountingLedgerEntry.findFirst({
    where: { id: ledgerEntryId, accountId: rec.accountId, isCancelled: false },
    select: { id: true, date: true, debit: true, credit: true },
  });
  if (!entry) throw new BusinessError('Ledger entry tidak ditemukan atau bukan milik akun ini.');

  const net = dec(entry.debit).sub(dec(entry.credit));
  if (item.statementAmount == null || !dec(item.statementAmount).eq(net)) {
    throw new BusinessError(
      `Nominal baris rekening koran (${item.statementAmount == null ? '-' : dec(item.statementAmount).toFixed(2)}) tidak sama dengan nilai entri buku (${net.toFixed(2)}). Pencocokan wajib nominal sama persis.`,
      RECON_AMOUNT_MISMATCH,
    );
  }
  const statementDay = statementDayOf(rec.statementDate);
  if (entry.date >= businessDayRange(statementDay).lt) {
    throw new BusinessError(
      `Entri buku bertanggal ${businessDayOf(entry.date)}, sesudah tanggal rekening koran ${statementDay}; cocokkan di rekonsiliasi periode berikutnya.`,
      RECON_ENTRY_AFTER_STATEMENT,
    );
  }
  const taken = await tx.bankReconciliationItem.findFirst({ where: { ledgerEntryId, isMatched: true }, select: { id: true } });
  if (taken) throw new BusinessError(ALREADY_MATCHED_MESSAGE, RECON_ENTRY_ALREADY_MATCHED, 409);

  return tx.bankReconciliationItem.update({ where: { id: itemId }, data: { ledgerEntryId, isMatched: true } });
}

export async function unmatchStatementItemInTx(tx: Tx, reconciliationId: string, itemId: string) {
  await lockDraft(tx, reconciliationId);
  const item = await tx.bankReconciliationItem.findFirst({ where: { id: itemId, reconciliationId } });
  if (!item) throw new BusinessError('Item tidak ditemukan.');
  return tx.bankReconciliationItem.update({ where: { id: itemId }, data: { ledgerEntryId: null, isMatched: false } });
}

/** Completes a Draft at a 0.00 difference, freezing the book balance as of the statement day. */
export async function completeReconciliationInTx(tx: Tx, reconciliationId: string) {
  const rec = await lockDraft(tx, reconciliationId);
  const items = await tx.bankReconciliationItem.count({ where: { reconciliationId } });
  if (items === 0) throw new BusinessError('Tidak ada baris rekening koran. Tambahkan item terlebih dahulu.');
  const figures = await draftFigures(tx, rec);
  if (!figures.difference.isZero()) {
    throw new BusinessError(
      `Rekonsiliasi belum seimbang: selisih ${figures.difference.toFixed(2)}. Selesai hanya bila selisih 0,00.`,
      RECON_NOT_BALANCED,
    );
  }
  return tx.bankReconciliation.update({
    where: { id: reconciliationId },
    data: { status: 'Completed', bookBalance: figures.bookBalance },
    include: { account: { select: { id: true, name: true, accountNumber: true } }, items: true },
  });
}

/** A second match of one entry that slipped past the check (a race) and hit the unique index. */
export function asMatchConflict(error: unknown): unknown {
  const e = error as { code?: string; message?: string } | null;
  const unique = e?.code === 'P2002' || (e?.message ?? '').includes('bank_reconciliation_items_matched_entry_key');
  return unique ? new BusinessError(ALREADY_MATCHED_MESSAGE, RECON_ENTRY_ALREADY_MATCHED, 409) : error;
}
