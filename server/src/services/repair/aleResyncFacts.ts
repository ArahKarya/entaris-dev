// What scripts/repair/e11-ale-resync.ts reads about a journal whose ledger rows are missing or differ from
// its lines (plan step 11, PR-11.L2): the lines, the active rows, the rows the lines ask for, the source
// document, and what speaks against writing them. Reads only, without locks, so it runs in the READ ONLY dry run.

import { Prisma, type JournalSourceType, type RootType } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { fiscalYearOn } from '../../utils/periodGuard';
import { findInventoryGlDiffs, inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { findAleJournalMismatches, type AleMismatchCause, type AleMismatchScope } from '../ledger/aleSyncCheck';
import { findNonJournalAle, type NonJournalAleGroup } from '../ledger/nonJournalAle';
import { ledgerRowsForJournal } from '../ledger/postJournal';
import { findJournalSourceDocuments, type JournalSourceDocument } from './journalSourceDocument';
import type { Tx } from './repairPlan';

/** The causes this script repairs; the others belong to 11.L1, e1-stt-cancel-model and e2-orphan-ale-repair. */
const RESYNC_CAUSES: readonly AleMismatchCause[] = ['no-ledger', 'amount-differs'];

/** A ledger row, or a journal line in the same shape. */
export interface LedgerRow {
  id: string;
  journalId: string;
  date: Date;
  fiscalYearId: string;
  fiscalYearName: string;
  yearClosed: boolean;
  accountId: string;
  accountNumber: string;
  accountName: string;
  rootType: RootType;
  /** A group or inactive account. */
  retired: boolean;
  partyId: string | null;
  partyName: string | null;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  description: string | null;
}

export interface ResyncJournal {
  id: string;
  entryNumber: string;
  status: string;
  date: Date;
  narration: string | null;
  fiscalYearId: string;
  sourceType: JournalSourceType | null;
  /** Its journal lines, by id. */
  lines: readonly LedgerRow[];
  /** Its active ledger rows, by id. */
  ledger: readonly LedgerRow[];
  /** The ledger rows its lines ask for, one per line. */
  target: readonly LedgerRow[];
  /** A line without a party on an account whose ledger rows name several, or name one only in part. */
  partyUnclear: boolean;
  /** null = no document (a manual journal); type 'Unknown' = it cannot be told. */
  document: JournalSourceDocument | null;
}

export interface MismatchedJournal extends ResyncJournal {
  cause: AleMismatchCause;
  /** AleJournalMismatch.difference. */
  difference: Prisma.Decimal;
  /** The stored fiscal year is not the one holding the date. */
  otherYear: boolean;
  /** It reverses another journal or is reversed by one, by link or by the "<number>-CXL" of the old cancel. */
  paired: boolean;
  /** An active ledger row is matched in a bank reconciliation. */
  reconciled: boolean;
  /** Active ledger rows booked to the document itself instead of to a journal, per fiscal year. */
  documentLedger: readonly NonJournalAleGroup[];
}

/** key -> items; Map.groupBy needs Node 21, production runs 20. */
export function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const own = groups.get(keyOf(item));
    if (own) own.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

/** The rows of `source` with the names of their account, party and year, by id. */
function readRows(tx: Tx, source: Prisma.Sql): Promise<LedgerRow[]> {
  return tx.$queryRaw<LedgerRow[]>`
    SELECT r.id, r.journal_id AS "journalId", r.date, r.fiscal_year_id AS "fiscalYearId", fy.name AS "fiscalYearName", fy.is_closed AS "yearClosed",
           r.account_id AS "accountId", a."accountNumber", a.name AS "accountName", a."rootType"::text AS "rootType",
           (a."isGroup" OR NOT a."isActive") AS retired, r.party_id AS "partyId", p.name AS "partyName", r.debit, r.credit, r.description
      FROM (${source}) r
      JOIN accounts a ON a.id = r.account_id
      JOIN fiscal_years fy ON fy.id = r.fiscal_year_id
      LEFT JOIN parties p ON p.id = r.party_id
     ORDER BY r.id`;
}

const linesOf = (tx: Tx, ids: readonly string[]): Promise<LedgerRow[]> => readRows(tx, Prisma.sql`
  SELECT l.id, l.journal_entry_id AS journal_id, j.date, j.fiscal_year_id, l.account_id, l.party_id, l.debit, l.credit, l.description
    FROM journal_entry_accounts l JOIN journal_entries j ON j.id = l.journal_entry_id
   WHERE j.id = ANY(${[...ids]}::text[])`);

const activeLedgerOf = (tx: Tx, ids: readonly string[]): Promise<LedgerRow[]> => readRows(tx, Prisma.sql`
  SELECT id, reference_id AS journal_id, date, fiscal_year_id, account_id, party_id, debit, credit, description
    FROM accounting_ledger_entries
   WHERE reference_type = 'JournalEntry' AND is_cancelled = false AND reference_id = ANY(${[...ids]}::text[])`);

type JournalHeader = Pick<ResyncJournal, 'id' | 'date' | 'narration' | 'fiscalYearId'>;

/**
 * The rows ledgerRowsForJournal makes of the lines. A line without a party keeps the one its account's
 * active ledger rows all name; a posting that gave its rows no party (ledgerPartyless) gets none.
 */
export function targetRows(
  journal: JournalHeader, lines: readonly LedgerRow[], ledger: readonly LedgerRow[], ledgerPartyless: boolean,
): Pick<ResyncJournal, 'target' | 'partyUnclear'> {
  const held = groupBy(ledger, (r) => r.accountId);
  const kept = lines.map((line) => {
    const named = line.partyId || ledgerPartyless ? [] : held.get(line.accountId) ?? [];
    const parties = new Set(named.map((r) => r.partyId));
    return { line, party: parties.size === 1 ? named[0] : line, unclear: parties.size > 1 };
  });
  const items = kept.map(({ line, party }) => ({ ...line, partyId: party.partyId }));
  const target = ledgerRowsForJournal({ ...journal, items }, { ledgerPartyless })
    .map(({ partyId = null }, i): LedgerRow => ({ ...items[i], partyId, partyName: partyId ? kept[i].party.partyName : null }));
  return { target, partyUnclear: kept.some((k) => k.unclear) };
}

/** The journals with their lines, active ledger rows and document, ordered by id as the plan orders its keys. */
export async function loadResyncJournals(tx: Tx, journalIds: readonly string[]): Promise<ResyncJournal[]> {
  const headers = await tx.journalEntry.findMany({
    where: { id: { in: [...journalIds] } },
    select: { id: true, entryNumber: true, status: true, date: true, narration: true, fiscalYearId: true, sourceType: true },
  });
  const lines = groupBy(await linesOf(tx, journalIds), (r) => r.journalId);
  const ledger = groupBy(await activeLedgerOf(tx, journalIds), (r) => r.journalId);
  const documents = await findJournalSourceDocuments(tx, journalIds);
  return [...headers].sort((a, b) => (a.id < b.id ? -1 : 1)).map((j): ResyncJournal => {
    const [own, active, document] = [lines.get(j.id) ?? [], ledger.get(j.id) ?? [], documents.get(j.id) ?? null];
    return { ...j, lines: own, ledger: active, document, ...targetRows(j, own, active, document?.ledgerPartyless ?? false) };
  });
}

/** Journals that belong to a reversal pair: writing one of the two without the other would reverse it twice, or not at all. */
async function pairedJournals(tx: Tx, journalIds: readonly string[]): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM journal_entries s
     WHERE s.id = ANY(${[...journalIds]}::text[])
       AND (s.reversed_by_id IS NOT NULL OR s.entry_number LIKE '%-CXL'
         OR EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversed_by_id = s.id OR r.entry_number = s.entry_number || '-CXL'))`;
  return new Set(rows.map((r) => r.id));
}

/** The submitted journals of `scope` whose active ledger rows are missing or differ from their lines. */
export async function loadMismatchedJournals(tx: Tx, scope: AleMismatchScope): Promise<MismatchedJournal[]> {
  const found = new Map((await findAleJournalMismatches(tx, scope)).rows.filter((r) => RESYNC_CAUSES.includes(r.cause)).map((r) => [r.journalId, r]));
  if (found.size === 0) return [];
  const journals = await loadResyncJournals(tx, [...found.keys()]);
  const paired = await pairedJournals(tx, [...found.keys()]);
  const matched = new Set((await tx.bankReconciliationItem.findMany({
    where: { isMatched: true, ledgerEntryId: { in: journals.flatMap((j) => j.ledger.map((r) => r.id)) } }, select: { ledgerEntryId: true },
  })).map((i) => i.ledgerEntryId));
  const documentIds = [...new Set(journals.flatMap((j) => j.document?.id ?? []))];
  const documentLedger = groupBy((await findNonJournalAle(tx, { referenceIds: documentIds })).rows, (g) => g.referenceId);
  const rows: MismatchedJournal[] = [];
  for (const j of journals) {
    const { cause, difference } = found.get(j.id)!;
    const year = await fiscalYearOn(tx, j.date);
    rows.push({
      ...j, cause, difference, otherYear: year !== null && year.id !== j.fiscalYearId, paired: paired.has(j.id),
      reconciled: j.ledger.some((r) => matched.has(r.id)), documentLedger: documentLedger.get(j.document?.id ?? '') ?? [],
    });
  }
  return rows;
}

/** The rows with their sides swapped: what taking them off does to the ledger. */
export const takenOff = <T extends { debit: Prisma.Decimal; credit: Prisma.Decimal }>(rows: readonly T[]): T[] =>
  rows.map((r) => ({ ...r, debit: r.credit, credit: r.debit }));

/** What the resync does to the ledger: the active rows off, the rows of the lines on. */
export const changeOf = ({ ledger, target }: Pick<ResyncJournal, 'ledger' | 'target'>): LedgerRow[] => [...takenOff(ledger), ...target];

/** One row per key with the net amount on its side, those at zero left out; names are those of the first row. */
export function netRows(rows: readonly LedgerRow[], keyOf: (row: LedgerRow) => string): LedgerRow[] {
  const zero = new Prisma.Decimal(0);
  return [...groupBy(rows, keyOf).values()].flatMap((own) => {
    const net = own.reduce((sum, r) => sum.plus(r.debit).minus(r.credit), zero);
    return net.isZero() ? [] : [{ ...own[0], debit: net.isNeg() ? zero : net, credit: net.isNeg() ? net.neg() : zero }];
  });
}

/** Statement date of the last completed reconciliation of each cash or bank account, by account id. */
export async function lastReconciliations(tx: Tx, accountIds: readonly string[]): Promise<Map<string, string>> {
  const rows = await tx.bankReconciliation.groupBy({
    by: ['accountId'], where: { status: 'Completed', accountId: { in: [...accountIds] } }, _max: { statementDate: true },
  });
  return new Map(rows.flatMap((r) => (r._max.statementDate ? [[r.accountId, businessDayOf(r._max.statementDate)] as const] : [])));
}

/** Journal ledger minus value book of each inventory account among `accountIds` (findInventoryGlDiffs). */
export async function inventoryDifferences(tx: Tx, accountIds: readonly string[]): Promise<Map<string, Prisma.Decimal>> {
  const stock = new Set((await inventoryAccountSet(tx)).map((a) => a.id));
  const own = [...new Set(accountIds)].filter((id) => stock.has(id));
  // The finder refuses a book without an INVENTORY account; that must not stop a plan without stock.
  if (own.length === 0) return new Map();
  const { accounts } = await findInventoryGlDiffs(tx, { accountIds: own });
  return new Map(accounts.flatMap((a) => (a.accountId ? [[a.accountId, new Prisma.Decimal(a.difference.toString())] as const] : [])));
}
