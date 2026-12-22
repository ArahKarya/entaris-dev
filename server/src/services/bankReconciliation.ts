// Bank reconciliation as of the statement date (E2-R21, plan step 9 PR-9.B1, owner decision #8).
//
// Amounts follow the bank statement: + money in, - money out. A ledger entry's amount is its net
// debit - credit, the same sign on a cash account (an asset), so the book balance here is debit -
// credit too.
//
// - Book balance = the account's active ledger rows up to the end of the statement day (WIB), through
//   ledgerQueries.accountBalancesAsOf. A Draft is recomputed whenever it is read or completed; a
//   Completed reconciliation keeps the figure stored when it was completed.
// - Outstanding book entries = active rows of the account up to the statement day that no statement
//   line of ANY reconciliation matches (one match per entry: index
//   bank_reconciliation_items_matched_entry_key).
// - Difference = statement balance - (book balance + unmatched statement lines - outstanding book
//   entries). Complete only at exactly 0.00.
// - A match needs the statement amount to equal the entry's net exactly and the entry dated on or
//   before the statement day.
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

const notMatchedSql = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM bank_reconciliation_items bri WHERE bri.ledger_entry_id = ale.id AND bri.is_matched)`;

function outstandingScope(accountId: string, day: Day, extra: readonly Prisma.Sql[] = []): Prisma.Sql {
  return scopeSql({ accountIds: [accountId] }, [Prisma.sql`ale.date < ${businessDayRange(day).lt}`, notMatchedSql, ...extra]);
}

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

/** Statement lines of the reconciliation no ledger entry matches (count and sum). */
export async function unmatchedStatementTally(db: Db, reconciliationId: string): Promise<Tally> {
  const [row] = await db.$queryRaw<Array<{ n: unknown; total: unknown }>>(Prisma.sql`
    SELECT COUNT(*) AS n, COALESCE(SUM(statement_amount), 0) AS total
    FROM bank_reconciliation_items
    WHERE reconciliation_id = ${reconciliationId} AND NOT is_matched`);
  return { count: Number(row?.n ?? 0), total: dec(row?.total) };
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
export function entryPageLimit(value: unknown): number {
  const n = Number(Array.isArray(value) ? value[0] : value);
  if (!Number.isFinite(n) || n < 1) return RECON_ENTRY_PAGE_DEFAULT;
  return Math.min(RECON_ENTRY_PAGE_MAX, Math.floor(n));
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

/** Statement balance - (book balance + unmatched statement lines - outstanding book entries). */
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
  const [bookBalance, outstandingBook, unmatchedStatement] = await Promise.all([
    bookBalanceAsOf(db, rec.accountId, statementDay),
    outstandingBookTally(db, rec.accountId, statementDay),
    unmatchedStatementTally(db, rec.id),
  ]);
  const difference = reconciliationDifference({
    statementBalance: dec(rec.statementBalance), bookBalance, unmatchedStatement: unmatchedStatement.total, outstandingBook: outstandingBook.total,
  });
  return { statementDay, bookBalance, outstandingBook, unmatchedStatement, difference };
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

/** Locks the reconciliation row so match, unmatch and complete of one reconciliation run one at a time. */
async function lockDraft(tx: Tx, id: string): Promise<LockedRecon> {
  const [rec] = await tx.$queryRaw<LockedRecon[]>(Prisma.sql`
    SELECT id, account_id AS "accountId", statement_date AS "statementDate", statement_balance AS "statementBalance", status
    FROM bank_reconciliations WHERE id = ${id} FOR UPDATE`);
  if (!rec) throw new BusinessError('Rekonsiliasi tidak ditemukan.');
  if (rec.status !== 'Draft') throw new BusinessError('Rekonsiliasi sudah selesai.');
  return rec;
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
  if (items === 0) throw new BusinessError('Tidak ada item statement. Tambahkan item terlebih dahulu.');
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
