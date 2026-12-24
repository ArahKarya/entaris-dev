// What scripts/repair/e11-ale-stale-void.ts reads about a journal whose ledger rows should not be active
// (plan step 11, PR-11.L1): the rows, the source document, and whatever may already have taken the rows
// back. Reads only, without locks, so it runs in the READ ONLY dry run.

import { Prisma, type RootType } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { businessDay } from '../../utils/periodGuard';
import { findInventoryGlDiffs, inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { findAleJournalMismatches, type AleMismatchCause, type AleMismatchScope } from '../ledger/aleSyncCheck';
import { findNonJournalAle, type NonJournalAleGroup } from '../ledger/nonJournalAle';
import { findJournalSourceDocuments, type JournalSourceDocument } from './journalSourceDocument';
import type { Tx } from './repairPlan';

/** The causes this script looks at; the others belong to 11.L2 and e2-orphan-ale-repair. */
const STALE_CAUSES: readonly AleMismatchCause[] = ['cancelled-active-ale', 'draft-with-ale', 'legacy-stt-pair'];

export interface StaleLedgerRow {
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
  /** A group or inactive account: a correction may only take its balance off. */
  retired: boolean;
  partyId: string | null;
  partyName: string | null;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
}

/** Another journal with active ledger rows that may cancel this one out. */
export interface CounterJournal {
  id: string;
  entryNumber: string;
  status: string;
  /** Its reversal, or the journal it reverses; otherwise a cancelled journal of the same document. */
  reversal: boolean;
  ledger: readonly StaleLedgerRow[];
}

export interface StaleJournal {
  id: string;
  entryNumber: string;
  status: string;
  date: Date;
  fiscalYearId: string;
  cause: AleMismatchCause;
  /** Its active ledger rows, by id. */
  ledger: readonly StaleLedgerRow[];
  /** null = no document (a manual journal); type 'Unknown' = it cannot be told. */
  document: JournalSourceDocument | null;
  counterparts: readonly CounterJournal[];
  /** Active ledger rows booked to the document itself instead of to a journal, per fiscal year. */
  documentLedger: readonly NonJournalAleGroup[];
}

/** key -> items; Map.groupBy needs Node 21, production runs 20. */
function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
}

/** Active ledger rows of the journals, by id. */
export async function activeLedgerRows(tx: Tx, journalIds: readonly string[]): Promise<StaleLedgerRow[]> {
  return tx.$queryRaw<StaleLedgerRow[]>`
    SELECT e.id, e.reference_id AS "journalId", e.date, e.fiscal_year_id AS "fiscalYearId", fy.name AS "fiscalYearName", fy.is_closed AS "yearClosed",
           e.account_id AS "accountId", a."accountNumber", a.name AS "accountName", a."rootType"::text AS "rootType",
           (a."isGroup" OR NOT a."isActive") AS retired, e.party_id AS "partyId", p.name AS "partyName", e.debit, e.credit
      FROM accounting_ledger_entries e
      JOIN accounts a ON a.id = e.account_id
      JOIN fiscal_years fy ON fy.id = e.fiscal_year_id
      LEFT JOIN parties p ON p.id = e.party_id
     WHERE e.reference_type = 'JournalEntry' AND e.is_cancelled = false AND e.reference_id = ANY(${[...journalIds]}::text[])
     ORDER BY e.id`;
}

interface Counterpart { journalId: string; id: string; entryNumber: string; status: string }

/** The reversal of each journal and the journal it reverses: by link, or by the "<number>-CXL" of the old cancel. */
function findReversals(tx: Tx, journalIds: readonly string[]): Promise<Counterpart[]> {
  const related = (on: Prisma.Sql) => Prisma.sql`
    SELECT s.id AS "journalId", r.id, r.entry_number AS "entryNumber", r.status::text AS status
      FROM journal_entries s JOIN journal_entries r ON ${on}
     WHERE s.id = ANY(${[...journalIds]}::text[])`;
  return tx.$queryRaw<Counterpart[]>`
    ${related(Prisma.sql`r.id = s.reversed_by_id`)}
    UNION ${related(Prisma.sql`r.reversed_by_id = s.id`)}
    UNION ${related(Prisma.sql`r.entry_number = s.entry_number || '-CXL'`)}
    UNION ${related(Prisma.sql`s.entry_number LIKE '%-CXL' AND r.entry_number = left(s.entry_number, -4)`)}
    ORDER BY 1, 2`;
}

/** Every cancelled journal of the book with active ledger rows: the siblings of a journal may lie outside the caller's scope. */
function findCancelledWithLedger(tx: Tx): Promise<Omit<Counterpart, 'journalId'>[]> {
  return tx.$queryRaw`
    SELECT j.id, j.entry_number AS "entryNumber", j.status::text AS status
      FROM journal_entries j
     WHERE j.status = 'Cancelled'
       AND EXISTS (SELECT 1 FROM accounting_ledger_entries e
                    WHERE e.reference_type = 'JournalEntry' AND e.reference_id = j.id AND e.is_cancelled = false)
     ORDER BY j.id`;
}

const documentKey = (d: JournalSourceDocument | null | undefined): string | null => (d?.id ? `${d.type} ${d.id}` : null);

/** The journals of `scope` with ledger rows that should not be active, ordered by id as the plan orders its keys. */
export async function loadStaleJournals(tx: Tx, scope: AleMismatchScope): Promise<StaleJournal[]> {
  const found = (await findAleJournalMismatches(tx, scope)).rows.filter((r) => STALE_CAUSES.includes(r.cause));
  const ids = found.map((r) => r.journalId).sort();
  if (ids.length === 0) return [];
  const causes = new Map(found.map((r) => [r.journalId, r.cause]));
  const headers = new Map((await tx.journalEntry.findMany({
    where: { id: { in: ids } }, select: { id: true, entryNumber: true, status: true, date: true, fiscalYearId: true },
  })).map((j) => [j.id, j]));
  const journals = ids.flatMap((id) => headers.get(id) ?? []);
  const [reversals, cancelled] = [await findReversals(tx, ids), await findCancelledWithLedger(tx)];
  const documents = await findJournalSourceDocuments(tx, [...ids, ...cancelled.map((c) => c.id)]);
  const counterpartsOf = (id: string): Omit<CounterJournal, 'ledger'>[] => {
    const own = reversals.filter((r) => r.journalId === id).map(({ journalId: _of, ...r }) => ({ ...r, reversal: true }));
    const key = documentKey(documents.get(id));
    const siblings = cancelled.filter((c) => c.id !== id && key !== null && documentKey(documents.get(c.id)) === key && !own.some((r) => r.id === c.id));
    return [...own, ...siblings.map((c) => ({ ...c, reversal: false }))];
  };
  const drafts = journals.map((j) => ({ ...j, counterparts: counterpartsOf(j.id) }));
  const ledger = await activeLedgerRows(tx, [...new Set([...ids, ...drafts.flatMap((j) => j.counterparts.map((c) => c.id))])]);
  const rowsOf = groupBy(ledger, (r) => r.journalId);
  const documentIds = [...new Set(ids.flatMap((id) => documents.get(id)?.id ?? []))];
  const documentLedger = groupBy((await findNonJournalAle(tx, { referenceIds: documentIds })).rows, (g) => g.referenceId);
  return drafts.map((j): StaleJournal => ({
    ...j,
    cause: causes.get(j.id) ?? 'cancelled-active-ale',
    ledger: rowsOf.get(j.id) ?? [],
    document: documents.get(j.id) ?? null,
    counterparts: j.counterparts.flatMap((c) => (rowsOf.has(c.id) ? [{ ...c, ledger: rowsOf.get(c.id) ?? [] }] : [])),
    documentLedger: documentLedger.get(documents.get(j.id)?.id ?? '') ?? [],
  }));
}

/** Debit - credit per account over the rows, accounts that come out at zero left out. */
export function netByAccount(rows: readonly StaleLedgerRow[]): Map<string, Prisma.Decimal> {
  const sums = rows.reduce(
    (net, r) => new Map([...net, [r.accountNumber, (net.get(r.accountNumber) ?? new Prisma.Decimal(0)).plus(r.debit).minus(r.credit)]]),
    new Map<string, Prisma.Decimal>(),
  );
  return new Map([...sums].filter(([, amount]) => !amount.isZero()).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Whether the other journals cancel this one out on every account: its reversals together, one cancelled
 * journal of the same document, or all of them. Voiding one side then takes the amount back twice.
 */
export function isNeutralized(journal: Pick<StaleJournal, 'ledger' | 'counterparts'>): boolean {
  const { ledger, counterparts } = journal;
  const reversals = counterparts.filter((c) => c.reversal);
  const groups = [reversals, counterparts, ...counterparts.map((c) => [c])].filter((g) => g.length > 0);
  return groups.some((g) => netByAccount([...ledger, ...g.flatMap((c) => c.ledger)]).size === 0);
}

/**
 * What the void does to each cash or bank account up to its last completed reconciliation (question #4),
 * e.g. '1.1.2 -500.00 up to 2027-03-31, 1 matched'. Empty map for a journal without such rows.
 */
export async function bankEffects(tx: Tx, rows: readonly StaleLedgerRow[], cashIds: ReadonlySet<string>): Promise<Map<string, string>> {
  const cash = rows.filter((r) => cashIds.has(r.accountId));
  if (cash.length === 0) return new Map();
  const last = new Map((await tx.bankReconciliation.groupBy({
    by: ['accountId'], where: { status: 'Completed', accountId: { in: [...new Set(cash.map((r) => r.accountId))] } }, _max: { statementDate: true },
  })).map((r) => [r.accountId, r._max.statementDate]));
  const matched = new Set((await tx.$queryRaw<{ id: string }[]>`
    SELECT ledger_entry_id AS id FROM bank_reconciliation_items WHERE is_matched AND ledger_entry_id = ANY(${cash.map((r) => r.id)}::text[])`).map((r) => r.id));
  const effect = (own: readonly StaleLedgerRow[]): string => {
    const until = last.get(own[0].accountId);
    const day = until ? businessDayOf(until) : null;
    const within = day === null ? own : own.filter((r) => businessDay(r.date) <= day);
    const amount = within.reduce((sum, r) => sum.plus(r.credit).minus(r.debit), new Prisma.Decimal(0));
    const hits = own.filter((r) => matched.has(r.id)).length;
    return `${own[0].accountNumber} ${amount.toFixed(2)} ${day === null ? '(never reconciled)' : `up to ${day}`}${hits > 0 ? `, ${hits} matched` : ''}`;
  };
  return new Map([...groupBy(cash, (r) => r.journalId)].map(([id, own]) =>
    [id, [...groupBy(own, (r) => r.accountId).values()].map(effect).join(', ')]));
}

/** Journal ledger minus value book of each inventory account the rows touch, by account id (findInventoryGlDiffs). */
export async function inventoryDifferences(tx: Tx, rows: readonly StaleLedgerRow[]): Promise<Map<string, Prisma.Decimal>> {
  const stock = new Set((await inventoryAccountSet(tx)).map((a) => a.id));
  const accountIds = [...new Set(rows.map((r) => r.accountId))].filter((id) => stock.has(id));
  // The finder refuses a book without an INVENTORY account; that must not stop a plan without stock.
  if (accountIds.length === 0) return new Map();
  const { accounts } = await findInventoryGlDiffs(tx, { accountIds });
  return new Map(accounts.flatMap((a) => (a.accountId ? [[a.accountId, new Prisma.Decimal(a.difference.toString())] as const] : [])));
}
