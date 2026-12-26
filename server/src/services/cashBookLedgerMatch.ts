/**
 * Draft Buku Kas rows that may already be in the general ledger (E7-R8, owner decision #30).
 * A row matches an active ledger entry (accounting_ledger_entries, not cancelled) on the draft's cash
 * account on the same business day with the same amount on the same side: kas masuk = debit of the
 * cash account, kas keluar = credit. Day and amount must be exact; a tolerance is a later step.
 *
 * Journals posted from the cash book itself (found through cash_book_draft_rows.journal_entry_id;
 * journal_entries.source_type is NULL on most older journals, so it cannot tell them apart) match only
 * when the description is the same too: a petty cash page often has several rows of one amount on a day.
 * The same row posted from another draft is thus asked about again at posting; rows of the draft itself
 * are not. A posted row of another draft that differs only in its description is named to the reader
 * (loadSimilarPosted), without a refusal: the text is often corrected before posting, but two purchases of
 * one amount on a day are common too. A match is named by its JV number (JV-…/DKB-… for a cash book row, with the draft it was posted from), or
 * by its Payment number for the older Payment entries that have no journal.
 *
 * Posting refuses a matched row until a user confirms it is a different transaction
 * (duplicate_ack_by/at), and the confirmation only holds for the ref it was given on. The confirmation
 * names the ref the user saw, so a match that changed in between is refused instead of confirmed.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessDayOf, businessDayRange } from '../utils/businessDate';
import { duplicateKey, mergeReasons, type Direction } from '../utils/cashBookRules';

type Tx = Prisma.TransactionClient;

/** Posting code of a row that matches the ledger and has no confirmation for that match. */
export const CASH_BOOK_LEDGER_DUPLICATE = 'CASH_BOOK_LEDGER_DUPLICATE';
/** Confirmation asked for a row that matches no ledger entry. */
export const CASH_BOOK_NO_LEDGER_MATCH = 'CASH_BOOK_NO_LEDGER_MATCH';
/** Confirmation sent for a ref that is no longer the row's match (409); the body carries the current one. */
export const CASH_BOOK_LEDGER_REF_CHANGED = 'CASH_BOOK_LEDGER_REF_CHANGED';

/** The row's match changed since the user saw it: they review the new ref before confirming. */
export class LedgerRefChangedError extends BusinessError {
  constructor(idx: number, public readonly duplicateRef: string) {
    super(`Baris ${idx}: kecocokan buku besar berubah menjadi ${duplicateRef}; periksa lagi sebelum mengonfirmasi.`, CASH_BOOK_LEDGER_REF_CHANGED, 409);
    this.name = 'LedgerRefChangedError';
  }
}
/** Row reason prefix; the client shows the ref next to it. */
export const LEDGER_DUPLICATE_REASON = 'mungkin sudah tercatat di buku besar';

/** Refs listed in duplicate_ref before it is cut short. */
const MAX_REFS = 3;
/** Ledger entries read per lookup; a cash account rarely has this many entries of one amount in the range. */
const MAX_ENTRIES = 5000;

export interface LedgerMatchInput {
  /** Caller's key for the row (row id or idx). */
  key: string;
  /** Business day `YYYY-MM-DD`. */
  day: string;
  amount: Decimal.Value;
  direction: Direction;
  description: string;
}

interface Candidate {
  day: string;
  debit: string;
  credit: string;
  ref: string;
  /** Set for a posted cash book row: it matches only a row with the same description. */
  cashBookKey: string | null;
}

const amountKey = (v: Decimal.Value): string => new Decimal(v).toFixed(2);

/** Active ledger entries of the cash account in the days and amounts asked, named by their JV / Payment number. */
async function loadCandidates(tx: Tx, cashAccountId: string, rows: readonly LedgerMatchInput[], draftId: string | undefined): Promise<Candidate[]> {
  const days = [...new Set(rows.map((r) => r.day))].sort();
  const amounts = [...new Set(rows.map((r) => amountKey(r.amount)))];
  const entries = await tx.accountingLedgerEntry.findMany({
    where: {
      accountId: cashAccountId,
      isCancelled: false,
      date: { gte: businessDayRange(days[0]).gte, lt: businessDayRange(days[days.length - 1]).lt },
      OR: [{ debit: { in: amounts } }, { credit: { in: amounts } }],
    },
    select: { date: true, debit: true, credit: true, referenceType: true, referenceId: true },
    take: MAX_ENTRIES,
  });
  if (entries.length === 0) return [];

  const journalIds = [...new Set(entries.filter((e) => e.referenceType === 'JournalEntry').map((e) => e.referenceId))];
  const paymentIds = [...new Set(entries.filter((e) => e.referenceType === 'Payment').map((e) => e.referenceId))];
  const [fromCashBook, journals, payments] = await Promise.all([
    journalIds.length
      ? tx.cashBookDraftRow.findMany({ where: { journalEntryId: { in: journalIds } }, select: { journalEntryId: true, draftId: true, description: true, direction: true, draft: { select: { draftNumber: true } } } })
      : [],
    journalIds.length
      ? tx.journalEntry.findMany({ where: { id: { in: journalIds }, status: { not: 'Cancelled' } }, select: { id: true, entryNumber: true } })
      : [],
    paymentIds.length
      ? tx.payment.findMany({ where: { id: { in: paymentIds }, status: { not: 'Cancelled' } }, select: { id: true, paymentNumber: true } })
      : [],
  ]);
  const cashBookRows = new Map(fromCashBook.map((r) => [r.journalEntryId, r]));
  const names = new Map<string, string>([
    ...journals.map((j): [string, string] => [`JournalEntry:${j.id}`, j.entryNumber]),
    ...payments.map((p): [string, string] => [`Payment:${p.id}`, p.paymentNumber]),
  ]);

  const out: Candidate[] = [];
  for (const e of entries) {
    const cashBookRow = e.referenceType === 'JournalEntry' ? cashBookRows.get(e.referenceId) : undefined;
    if (cashBookRow && cashBookRow.draftId === draftId) continue;
    // A journal or Payment that is cancelled (or a reference this lookup cannot name) is not a match.
    const name = names.get(`${e.referenceType}:${e.referenceId}`);
    if (!name) continue;
    const day = businessDayOf(e.date);
    const debit = amountKey(e.debit.toString());
    const credit = amountKey(e.credit.toString());
    const direction = cashBookRow?.direction as Direction;
    out.push({
      day, debit, credit,
      ref: cashBookRow ? `${name}/${cashBookRow.draft.draftNumber}` : name,
      cashBookKey: cashBookRow ? duplicateKey(day, direction === 'masuk' ? debit : credit, direction, cashBookRow.description) : null,
    });
  }
  return out;
}

/** `duplicate_ref` text: the matched numbers, sorted, at most MAX_REFS then "(+n)". */
export function formatLedgerRefs(refs: readonly string[]): string {
  const unique = [...new Set(refs)].sort();
  const shown = unique.slice(0, MAX_REFS).join(', ');
  return unique.length > MAX_REFS ? `${shown} (+${unique.length - MAX_REFS})` : shown;
}

/**
 * Ledger matches of draft rows on a cash account. Returns row key -> duplicate_ref text; rows without
 * a match are absent.
 */
export async function loadLedgerMatches(
  tx: Tx,
  cashAccountId: string,
  rows: readonly LedgerMatchInput[],
  /** The draft the rows belong to: its own posted rows are no match. */
  draftId?: string,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (rows.length === 0) return result;
  const candidates = await loadCandidates(tx, cashAccountId, rows, draftId);
  if (candidates.length === 0) return result;
  for (const r of rows) {
    const key = duplicateKey(r.day, r.amount, r.direction, r.description);
    const refs = candidates
      .filter((c) => isSameMoney(c, r))
      .filter((c) => c.cashBookKey === null || c.cashBookKey === key)
      .map((c) => c.ref);
    if (refs.length > 0) result.set(r.key, formatLedgerRefs(refs));
  }
  return result;
}

/** Same day, amount and side. */
const isSameMoney = (c: Candidate, r: LedgerMatchInput): boolean =>
  c.day === r.day && (r.direction === 'masuk' ? c.debit : c.credit) === amountKey(r.amount);

/**
 * Rows posted from another draft with the same day, amount and side as a row but another description:
 * row key -> refs, for information only. `rows` are all rows of the draft: a posted row that one of them
 * repeats word for word belongs to that one (loadLedgerMatches) and is not named for the others.
 */
export async function loadSimilarPosted(tx: Tx, cashAccountId: string, rows: readonly LedgerMatchInput[], draftId: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (rows.length === 0) return result;
  const repeated = new Set(rows.map((r) => duplicateKey(r.day, r.amount, r.direction, r.description)));
  const candidates = (await loadCandidates(tx, cashAccountId, rows, draftId)).filter((c) => c.cashBookKey !== null && !repeated.has(c.cashBookKey));
  for (const r of rows) {
    const refs = candidates.filter((c) => isSameMoney(c, r)).map((c) => c.ref);
    if (refs.length > 0) result.set(r.key, formatLedgerRefs(refs));
  }
  return result;
}

/** Row reason for a ledger match. */
export const ledgerDuplicateReason = (ref: string): string => `${LEDGER_DUPLICATE_REASON} (${ref})`;

/** Whether a row's confirmation covers its current match. */
export const isLedgerDuplicateAcked = (row: { duplicateRef: string | null; duplicateAckAt: Date | null }, ref: string): boolean =>
  !!row.duplicateAckAt && row.duplicateRef === ref;

/** Row reason with its ledger-duplicate part replaced by the one for `ref` (or dropped when null). */
export function withLedgerDuplicateReason(reason: string | null, ref: string | null): string | null {
  const kept = (reason ?? '').split('; ').filter((part) => !part.startsWith(LEDGER_DUPLICATE_REASON));
  return mergeReasons([...kept, ref ? ledgerDuplicateReason(ref) : null]);
}

/**
 * Recompute duplicate_ref of the unposted rows of a draft after row edits or a cash account change
 * (create and append set it in prepareRows). A confirmation is kept only while the ref stays the
 * same; a new match marks the row for review, a row that no longer matches loses the ref.
 */
export async function refreshDraftLedgerDuplicates(tx: Tx, draftId: string): Promise<number> {
  const draft = await tx.cashBookDraft.findUnique({
    where: { id: draftId },
    select: {
      cashAccountId: true,
      rows: {
        where: { journalEntryId: null },
        select: { id: true, rowDate: true, amount: true, direction: true, description: true, reason: true, duplicateRef: true },
      },
    },
  });
  if (!draft) throw new BusinessError('Draft buku kas tidak ditemukan.');
  const matches = await loadLedgerMatches(
    tx,
    draft.cashAccountId,
    draft.rows.map((r) => ({ key: r.id, day: r.rowDate.toISOString().slice(0, 10), amount: r.amount.toString(), direction: r.direction as Direction, description: r.description })),
    draftId,
  );
  let changed = 0;
  for (const r of draft.rows) {
    const ref = matches.get(r.id) ?? null;
    if (ref === r.duplicateRef) continue;
    await tx.cashBookDraftRow.update({
      where: { id: r.id },
      data: {
        duplicateRef: ref,
        duplicateAckBy: null,
        duplicateAckAt: null,
        reason: withLedgerDuplicateReason(r.reason, ref),
        ...(ref ? { needsReview: true } : {}),
      },
    });
    changed += 1;
  }
  return changed;
}
