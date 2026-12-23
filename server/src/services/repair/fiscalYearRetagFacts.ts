// What scripts/repair/e11-fiscal-year-retag.ts reads about a journal booked to another fiscal year than
// the one holding its date (plan step 11, PR-11.L3). Reads only, without locks, so it runs in the READ
// ONLY dry run.

import type { FiscalYear, Prisma, RootType } from '@prisma/client';
import { businessDay, fiscalYearOn } from '../../utils/periodGuard';
import { findAleFiscalYearMismatches, findMisdatedJournalIds } from '../ledger/aleFiscalYearCheck';
import { findAleJournalMismatches, type AleMismatchRow } from '../ledger/aleSyncCheck';
import { findDocumentLedgerOfJournals, type NonJournalAleGroup } from '../ledger/nonJournalAle';
import { planSttCancelLegacy } from '../ledger/sttCancelLegacy';
import type { Tx } from './repairPlan';

/** Limits the plan to these journals; the whole book without it. */
export interface RetagScope {
  journalIds?: readonly string[];
}

export interface RetagLedgerRow {
  id: string;
  journalId: string;
  date: Date;
  fiscalYearId: string;
  fiscalYearName: string;
  yearClosed: boolean;
  /** Year holding the date of the row itself. */
  ownYearId: string | null;
  accountId: string;
  accountNumber: string;
  accountName: string;
  rootType: RootType;
  partyId: string | null;
  partyName: string | null;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  isCancelled: boolean;
}

export interface RetagJournal {
  id: string;
  entryNumber: string;
  date: Date;
  status: string;
  createdAt: Date;
  /** Year the journal is booked to. */
  stored: FiscalYear;
  /** Year holding the date of the journal; null when no fiscal year covers it. */
  target: FiscalYear | null;
  /** The original or the -CXL of a goods receipt that was cancelled the old way (question #5). */
  sttPair: boolean;
  /** All its ledger rows by id, the cancelled ones included. */
  ledger: readonly RetagLedgerRow[];
  /** Active ledger rows booked to its document itself instead of to a journal, per fiscal year. */
  documentLedger: readonly NonJournalAleGroup[];
  /** How its active ledger rows differ from its lines; null when they agree. */
  mismatch: Pick<AleMismatchRow, 'cause' | 'difference'> | null;
}

/** Journals with a wrong year, and ids that only ledger rows still carry: their journal is gone. */
export interface RetagFindings {
  journals: RetagJournal[];
  gone: string[];
}

/** Every ledger row of the journals, by id. */
export function ledgerRowsOf(tx: Tx, journalIds: readonly string[]): Promise<Omit<RetagLedgerRow, 'ownYearId'>[]> {
  return tx.$queryRaw`
    SELECT e.id, e.reference_id AS "journalId", e.date, e.fiscal_year_id AS "fiscalYearId", fy.name AS "fiscalYearName", fy.is_closed AS "yearClosed",
           e.account_id AS "accountId", a."accountNumber", a.name AS "accountName", a."rootType"::text AS "rootType",
           e.party_id AS "partyId", p.name AS "partyName", e.debit, e.credit, e.is_cancelled AS "isCancelled"
      FROM accounting_ledger_entries e
      JOIN accounts a ON a.id = e.account_id
      JOIN fiscal_years fy ON fy.id = e.fiscal_year_id
      LEFT JOIN parties p ON p.id = e.party_id
     WHERE e.reference_type = 'JournalEntry' AND e.reference_id = ANY(${[...journalIds]}::text[])
     ORDER BY e.id`;
}

/** Of these journals, the ones that belong to a goods receipt with a -CXL journal, by the planner of e1-stt-cancel-model. */
async function sttPairIds(tx: Tx, entryNumbers: readonly string[]): Promise<Set<string>> {
  const sttNumbers = [...new Set(entryNumbers.filter((n) => n.startsWith('JV-')).map((n) => n.slice('JV-'.length).replace(/-CXL$/, '')))];
  const pairs = await planSttCancelLegacy(tx, { sttNumbers });
  return new Set(pairs.flatMap((p) => (p.original ? [p.original.id, p.cxl.id] : [p.cxl.id])));
}

/** Year per business day by the one rule of the period guard. */
async function yearsOf(tx: Tx, dates: readonly Date[]): Promise<(date: Date) => FiscalYear | null> {
  const years = new Map<string, FiscalYear | null>();
  for (const date of dates) {
    const day = businessDay(date);
    if (!years.has(day)) years.set(day, await fiscalYearOn(tx, date));
  }
  return (date) => years.get(businessDay(date)) ?? null;
}

/** Every journal of `scope` that is booked, or has a ledger row booked, to another year than that of its date; by id. */
export async function loadRetagJournals(tx: Tx, scope: RetagScope): Promise<RetagFindings> {
  const rows = (await findAleFiscalYearMismatches(tx, scope)).rows;
  const ids = [...new Set([...rows.map((r) => r.journalId), ...(await findMisdatedJournalIds(tx, scope))])].sort();
  if (ids.length === 0) return { journals: [], gone: [] };
  const headers = await tx.journalEntry.findMany({
    where: { id: { in: ids } }, orderBy: { id: 'asc' },
    select: { id: true, entryNumber: true, date: true, status: true, createdAt: true, fiscalYear: true },
  });
  const headerIds = headers.map((j) => j.id);
  const ledger = await ledgerRowsOf(tx, headerIds);
  const documentLedger = await findDocumentLedgerOfJournals(tx, headerIds);
  const mismatches = new Map((await findAleJournalMismatches(tx, { journalIds: headerIds })).rows.map((r) => [r.journalId, r]));
  const yearOf = await yearsOf(tx, [...headers, ...ledger].map((r) => r.date));
  const pairs = await sttPairIds(tx, headers.map((j) => j.entryNumber));
  const byJournal = new Map<string, RetagLedgerRow[]>();
  for (const row of ledger) {
    const own = byJournal.get(row.journalId) ?? [];
    own.push({ ...row, ownYearId: yearOf(row.date)?.id ?? null });
    byJournal.set(row.journalId, own);
  }
  const known = new Set(headerIds);
  return {
    journals: headers.map(({ fiscalYear, ...j }) => ({
      ...j, stored: fiscalYear, target: yearOf(j.date), sttPair: pairs.has(j.id), ledger: byJournal.get(j.id) ?? [],
      documentLedger: documentLedger.get(j.id) ?? [], mismatch: mismatches.get(j.id) ?? null,
    })),
    gone: ids.filter((id) => !known.has(id)),
  };
}
