// Match suggestions for a Draft bank reconciliation (plan step 13 PR-13.B5). Read only: a match is made
// through matchStatementItemInTx, and only an entry it would accept is suggested: outstanding at the
// statement day, exactly the line's amount, matched in no reconciliation at all.
//
// `tinggi` = the only candidate in both directions: the line has one entry, and no other open statement
// line of the account has that amount. Lines of its other reconciliations count too, because the entry
// may belong to one of them (last month's fee, booked late).
//
// One line to several entries (a batched deposit) is not suggested: a match is one to one.
//
// A line whose matched entry was voided since is listed too, as `entri_dibatalkan` and without
// candidates: the figures count it as unmatched, but a match is refused until it is unmatched.
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessDayOf, daysBetween } from '../utils/businessDate';
import { liveMatchSql, outstandingScope, statementDayOf } from './bankReconciliation';
import { decodeLedgerCursor, encodeLedgerCursor, type Day } from './ledger/ledgerQueries';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'bankReconciliation'>;

/** Statement lines per page; the default keeps a page inside one MCP answer. */
export const RECON_SUGGEST_PAGE_DEFAULT = 30;
export const RECON_SUGGEST_PAGE_MAX = 500;
const MAX_CANDIDATES = 3;
/** Statement descriptions have no length limit; nothing longer than this is loaded, compared or returned. */
const MAX_TEXT = 200;

export interface OpenLine {
  id: string;
  amount: string | null;
  description: string | null;
  day: Day | null;
  /** Open statement lines of the account with this amount, this one included. */
  sameAmount: number;
  /** Still matched, to an entry voided since. */
  matchVoided: boolean;
}

export interface OpenEntry {
  id: string;
  amount: string;
  description: string | null;
  referenceNumber: string | null;
  day: Day;
}

export interface MatchCandidate {
  ledgerEntryId: string;
  date: Day;
  amount: string;
  description: string | null;
  referenceNumber: string | null;
  /** Days between the statement line and the entry; null when the line has no date. */
  daysApart: number | null;
  /** 0 to 1: how many words of the two descriptions agree. */
  similarity: number;
  keyakinan: 'tinggi' | 'rendah';
}

export interface LineSuggestion {
  itemId: string;
  statementAmount: string | null;
  statementDesc: string | null;
  statementDate: Day | null;
  /** `tidak_ada_pasangan`: nothing matchable here; the entry may be dated after the statement or matched elsewhere. */
  hasil: 'ada_calon' | 'tidak_ada_pasangan' | 'entri_dibatalkan';
  /** Every matchable entry of this amount; `candidates` holds the best three. */
  candidateCount: number;
  candidates: MatchCandidate[];
}

interface PooledEntry extends OpenEntry {
  dayNumber: number;
  words: ReadonlySet<string>;
}

const dayNumber = (day: Day): number => daysBetween('1970-01-01', day);
const wordsOf = (...texts: Array<string | null>): ReadonlySet<string> =>
  new Set(texts.map((text) => text?.slice(0, MAX_TEXT)).join(' ').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
const short = (text: string | null) => (text && text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);
/** One character more than `short` keeps, so it still sees that the text was cut. */
const leftSql = (text: Prisma.Sql) => Prisma.sql`LEFT(${text}, ${MAX_TEXT + 1}::int)`;

function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const shared = [...a].filter((w) => b.has(w)).length;
  return Math.round((200 * shared) / (a.size + b.size)) / 100;
}

/** The entries by amount, in ledger order. */
export function poolByAmount(entries: readonly OpenEntry[]): Map<string, PooledEntry[]> {
  const pools = new Map<string, PooledEntry[]>();
  for (const e of entries) {
    const pooled = { ...e, dayNumber: dayNumber(e.day), words: wordsOf(e.description, e.referenceNumber) };
    const pool = pools.get(e.amount);
    if (pool) pool.push(pooled);
    else pools.set(e.amount, [pooled]);
  }
  return pools;
}

function outcomeOf(line: OpenLine, pool: readonly PooledEntry[]): LineSuggestion['hasil'] {
  if (line.matchVoided) return 'entri_dibatalkan';
  return pool.length > 0 ? 'ada_calon' : 'tidak_ada_pasangan';
}

const isCertain = (line: OpenLine, pool: readonly PooledEntry[]) => pool.length === 1 && line.sameAmount === 1;

/** The best three entries of the line's amount: nearest date, then the most similar description, then ledger order. */
export function suggestLine(line: OpenLine, pool: readonly PooledEntry[]): LineSuggestion {
  const lineDay = line.day === null ? null : dayNumber(line.day);
  const words = wordsOf(line.description);
  const dated = pool.map((entry) => ({ entry, apart: lineDay === null ? 0 : Math.abs(entry.dayNumber - lineDay) }));
  // Descriptions are only compared for entries near enough to reach the top three.
  const furthest = dated.map((d) => d.apart).sort((a, b) => a - b)[MAX_CANDIDATES - 1] ?? Infinity;
  const best = dated
    .filter((d) => d.apart <= furthest)
    .map((d) => ({ ...d, similarity: similarity(words, d.entry.words) }))
    .sort((a, b) => a.apart - b.apart || b.similarity - a.similarity)
    .slice(0, MAX_CANDIDATES);
  return {
    itemId: line.id,
    statementAmount: line.amount,
    statementDesc: short(line.description),
    statementDate: line.day,
    hasil: outcomeOf(line, pool),
    candidateCount: pool.length,
    candidates: best.map(({ entry, apart, similarity: score }) => ({
      ledgerEntryId: entry.id,
      date: entry.day,
      amount: entry.amount,
      description: short(entry.description),
      referenceNumber: entry.referenceNumber,
      daysApart: lineDay === null ? null : apart,
      similarity: score,
      keyakinan: isCertain(line, pool) ? 'tinggi' : 'rendah',
    })),
  };
}

const money = (v: unknown): string => new Prisma.Decimal(String(v)).toFixed(2);

/** This Draft's lines without a live match, each with the number of open lines of its amount on the account. */
async function openLines(db: Db, rec: { id: string; accountId: string }): Promise<Array<OpenLine & { createdAt: Date }>> {
  const rows = await db.$queryRaw<Array<{ id: string; amount: unknown; description: string | null; date: Date | null; createdAt: Date; sameAmount: unknown; matchVoided: boolean }>>(Prisma.sql`
    SELECT line.id, line.amount, ${leftSql(Prisma.sql`line.description`)} AS description, line.date, line."createdAt",
           line."sameAmount", line.is_matched AS "matchVoided" FROM (
      SELECT bri.id, bri.reconciliation_id, bri.is_matched, bri.statement_amount AS amount, bri.statement_desc AS description,
             bri.statement_date AS date, bri.created_at AS "createdAt", COUNT(*) OVER (PARTITION BY bri.statement_amount) AS "sameAmount"
      FROM bank_reconciliation_items bri JOIN bank_reconciliations br ON br.id = bri.reconciliation_id
      WHERE br.account_id = ${rec.accountId} AND NOT ${liveMatchSql}) line
    WHERE line.reconciliation_id = ${rec.id}
    ORDER BY line."createdAt", line.id COLLATE "C"`);
  return rows.map((r) => ({
    id: r.id,
    amount: r.amount == null ? null : money(r.amount),
    description: r.description,
    day: r.date && businessDayOf(r.date),
    createdAt: r.createdAt,
    sameAmount: Number(r.sameAmount),
    matchVoided: r.matchVoided,
  }));
}

/** Every entry a line of this Draft could be matched to, in one query whatever the number of lines. */
async function openEntries(db: Db, rec: { id: string; accountId: string }, statementDay: Day): Promise<OpenEntry[]> {
  const matchable = [
    Prisma.sql`ale.debit - ale.credit IN (
      SELECT own.statement_amount FROM bank_reconciliation_items own WHERE own.reconciliation_id = ${rec.id} AND NOT own.is_matched)`,
    Prisma.sql`NOT EXISTS (SELECT 1 FROM bank_reconciliation_items taken WHERE taken.ledger_entry_id = ale.id AND taken.is_matched)`,
  ];
  const rows = await db.$queryRaw<Array<Omit<OpenEntry, 'amount' | 'day'> & { amount: unknown; date: Date }>>(Prisma.sql`
    SELECT ale.id, ale.date, ale.debit - ale.credit AS amount,
           ${leftSql(Prisma.sql`COALESCE(NULLIF(ale.description, ''), je.narration)`)} AS description, je.entry_number AS "referenceNumber"
    FROM accounting_ledger_entries ale
    LEFT JOIN journal_entries je ON ale.reference_type = 'JournalEntry' AND je.id = ale.reference_id
    WHERE ${outstandingScope(rec.accountId, statementDay, matchable)}
    ORDER BY ale.date, ale.created_at, ale.id`);
  return rows.map(({ date, ...r }) => ({ ...r, amount: money(r.amount), day: businessDayOf(date) }));
}

/** One page of the Draft's unmatched lines with their suggestions; `summary` counts all of them. */
export async function suggestForReconciliation(db: Db, id: string, page: { cursor: string | null; limit: number }) {
  const rec = await db.bankReconciliation.findUnique({ where: { id }, select: { id: true, accountId: true, statementDate: true, status: true } });
  if (!rec) throw new BusinessError('Rekonsiliasi tidak ditemukan.', undefined, 404);
  if (rec.status !== 'Draft') throw new BusinessError('Rekonsiliasi sudah selesai.');
  const after = page.cursor ? decodeLedgerCursor(page.cursor) : null;
  const statementDay = statementDayOf(rec.statementDate);
  const [lines, entries] = await Promise.all([openLines(db, rec), openEntries(db, rec, statementDay)]);
  const pools = poolByAmount(entries);
  const poolOf = (line: OpenLine) => (line.amount === null || line.matchVoided ? [] : pools.get(line.amount) ?? []);
  const outcomes = lines.map((l) => outcomeOf(l, poolOf(l)));

  // The cursor is a line's position, so lines matched or deleted since the previous page do not shift it.
  const rest = after
    ? lines.filter((l) => l.createdAt > after.createdAt || (l.createdAt.getTime() === after.createdAt.getTime() && l.id > after.id))
    : lines;
  const shown = rest.slice(0, page.limit);
  const last = shown[shown.length - 1];
  const truncated = rest.length > shown.length;
  return {
    reconciliationId: rec.id,
    statementDay,
    summary: {
      unmatched: lines.length,
      tinggi: lines.filter((l) => isCertain(l, poolOf(l))).length,
      tanpaPasangan: outcomes.filter((o) => o === 'tidak_ada_pasangan').length,
      entriDibatalkan: outcomes.filter((o) => o === 'entri_dibatalkan').length,
    },
    items: shown.map((l) => suggestLine(l, poolOf(l))),
    truncated,
    nextCursor: truncated && last ? encodeLedgerCursor({ date: last.createdAt, createdAt: last.createdAt, id: last.id }) : null,
  };
}
