// The fiscal year of a journal follows its date (E2-R5; plan step 11, PR-11.L3). Core of
// scripts/repair/e11-fiscal-year-retag.ts. Older code booked a journal to the year of its source
// document. The repair changes the stored year of the journal and of the ledger rows that carry the same
// wrong year, and nothing else: no date, no amount, no stored balance (those run over all years).
//
// Every year involved has to be open (question #5): the stored one, the one of the date, and that of
// every ledger row. A ledger row in a third year is never moved, and the whole journal then waits for a
// person, because moving the rest would leave its rows split over two years.

import { Prisma } from '@prisma/client';
import { businessDay, fiscalYearOn, type PeriodRef } from '../../utils/periodGuard';
import { mappedAccount } from '../systemAccounts';
import { ledgerRowsOf, loadRetagJournals, type RetagJournal, type RetagLedgerRow, type RetagScope } from './fiscalYearRetagFacts';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep } from './repairBatch';
import type { CorrectionLine } from './repairCorrections';
import type { EffectiveLine } from './repairManifest';
import { assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandler } from './repairUndo';

export const FISCAL_YEAR_RETAG_SCRIPT = 'e11-fiscal-year-retag';
const RETAG = 'retag-fy';
const ZERO = new Prisma.Decimal(0);

export type RetagCause =
  | 'journal-year-differs' // nothing speaks against the move
  | 'legacy-stt-pair' | 'ledger-year-differs' | 'ledger-date-differs' | 'ledger-unbalanced'
  | 'post-close-misbooked' // written into a closed year after its close, dated in an open one
  | 'journal-gone';

/** What decides about one journal, its period aside. */
export interface RetagFacts {
  /** An active ledger row stays in another year than that of the journal's date. */
  strayRows: boolean;
  /** A ledger row is dated in another year than its journal. */
  otherDates: boolean;
  /** The active ledger rows add up to zero. */
  balanced: boolean;
  sttPair: boolean;
}

/** Class of one journal whose years are all open; the first rule that holds wins. */
export function classifyRetag(f: RetagFacts): { cls: 'repair' | 'review'; cause: RetagCause; choices?: readonly string[] } {
  if (f.strayRows) return { cls: 'review', cause: 'ledger-year-differs' };
  if (f.otherDates) return { cls: 'review', cause: 'ledger-date-differs' };
  if (!f.balanced) return { cls: 'review', cause: 'ledger-unbalanced' };
  return f.sttPair ? { cls: 'repair', cause: 'legacy-stt-pair', choices: ['skip', 'apply'] } : { cls: 'repair', cause: 'journal-year-differs' };
}

/** What the reader of the CSV has to know about a row this script does not write by default. */
const NOTES: Partial<Record<RetagCause, string>> = {
  'legacy-stt-pair': 'half of an old goods receipt cancel: moving it shows the receipt in one year and its cancel in the other; skip unless apply is written',
  'ledger-year-differs': 'a ledger row in a year that is neither that of the journal nor that of its date is not moved, and the rest would be split from it',
  'ledger-date-differs': 'a ledger row is dated in another year than its journal, settle the date first',
  'ledger-unbalanced': 'the ledger rows do not balance, a move would take the difference into the other year',
  'post-close-misbooked': 'the profit and loss by date already counts it, only the close of the open year (by stored year) misses it: '
    + 'once posted, the proposal is in that close and a second time in the profit and loss by date',
};

const keyOf = (journalId: string): string => `JE-${journalId}`;
const journalIdOf = (key: string): string => key.slice('JE-'.length);
const isResult = (row: Pick<RetagLedgerRow, 'rootType'>): boolean => row.rootType === 'REVENUE' || row.rootType === 'EXPENSE';
const sum = (values: readonly Prisma.Decimal[]): Prisma.Decimal => values.reduce((s, v) => s.plus(v), ZERO);
const profitOf = (rows: readonly RetagLedgerRow[]): Prisma.Decimal => sum(rows.filter(isResult).map((r) => r.credit.minus(r.debit)));

const active = (journal: RetagJournal): RetagLedgerRow[] => journal.ledger.filter((r) => !r.isCancelled);

/** The ledger rows that follow the journal, cancelled ones included: those booked to its own wrong year. */
const movingRows = ({ stored, target, ledger }: RetagJournal): RetagLedgerRow[] =>
  (stored.id === target?.id ? [] : ledger.filter((r) => r.fiscalYearId === stored.id));

/** The journal and every ledger row, each with its date and stored fiscal year (plan §2.4). */
const periodRefs = (journal: { date: Date; fiscalYearId: string }, rows: readonly (PeriodRef & { fiscalYearId: string })[]): PeriodRef[] =>
  [journal, ...rows].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));

function factsOf(journal: RetagJournal): RetagFacts {
  const { target, ledger, sttPair } = journal;
  const moves = new Set(movingRows(journal).map((r) => r.id));
  const rows = active(journal);
  return {
    strayRows: rows.some((r) => !moves.has(r.id) && r.fiscalYearId !== target?.id),
    otherDates: ledger.some((r) => r.ownYearId !== (target?.id ?? null)),
    balanced: sum(rows.map((r) => r.debit.minus(r.credit))).isZero(),
    sttPair,
  };
}

/** Dated in an open year, booked to a closed one, and written after that one closed (question #5). */
const isPostCloseMisbooked = ({ status, stored, target, createdAt }: RetagJournal): boolean =>
  status === 'Submitted' && stored.isClosed && stored.closedAt !== null && createdAt > stored.closedAt && target !== null && !target.isClosed;

/** The income and expense rows once more in the running year, against Retained Earnings (questions #2, #5). */
async function correctionOf(tx: Tx, journal: RetagJournal): Promise<CorrectionLine[]> {
  const rows = active(journal).filter((r) => r.fiscalYearId === journal.stored.id && isResult(r));
  const net = new Map<string, Prisma.Decimal>();
  for (const r of rows) net.set(r.accountNumber, (net.get(r.accountNumber) ?? ZERO).plus(r.debit).minus(r.credit));
  const memo = `Reklas laba rugi ${journal.entryNumber}, tercatat di tahun buku ${journal.stored.name}`;
  const line = (accountNumber: string, amount: Prisma.Decimal): CorrectionLine =>
    ({ kind: 'doc', accountNumber, debit: Prisma.Decimal.max(amount, 0), credit: Prisma.Decimal.max(amount.neg(), 0), memo });
  const lines = [...net].filter(([, amount]) => !amount.isZero()).map(([number, amount]) => line(number, amount));
  if (lines.length === 0) return [];
  const profit = profitOf(rows);
  return profit.isZero() ? lines : [...lines, line((await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber, profit)];
}

const yearText = (year: { name: string; isClosed: boolean } | null): string => (year ? `${year.name}${year.isClosed ? ' (closed)' : ''}` : 'none');

/** The columns the accountant reads. */
function detailOf(journal: RetagJournal, cause: RetagCause): RepairPlanRow['detail'] {
  const { stored, target } = journal;
  const rows = active(journal);
  const moving = movingRows(journal);
  const profit = profitOf(moving.filter((r) => !r.isCancelled));
  const cancelled = moving.filter((r) => r.isCancelled).length;
  return {
    document: journal.entryNumber,
    date: businessDay(journal.date),
    accounts: rows.map((r) => `${r.accountNumber} ${r.debit.isZero() ? `C ${r.credit.toFixed(2)}` : `D ${r.debit.toFixed(2)}`} @ ${yearText({ name: r.fiscalYearName, isClosed: r.yearClosed })}`).join(', '),
    party: [...new Set(rows.flatMap((r) => r.partyName ?? []))].join(', ') || null,
    status: journal.status,
    stored_year: yearText(stored),
    expected_year: yearText(target),
    // Credit minus debit of income and expense that leaves the one year for the other.
    profit_effect: target && !profit.isZero() ? `${stored.name} ${profit.neg().toFixed(2)}, ${target.name} ${profit.toFixed(2)}` : null,
    cancelled_rows: cancelled > 0 ? cancelled : null,
    note: NOTES[cause] ?? null,
  };
}

async function planRow(tx: Tx, journal: RetagJournal): Promise<RepairPlanRow> {
  const { stored, target } = journal;
  const refs = periodRefs({ date: journal.date, fiscalYearId: stored.id }, journal.ledger);
  const period: PeriodStatus = await periodStatusNoLock(tx, refs);
  const verdict = classifyRetag(factsOf(journal));
  const misbooked = isPostCloseMisbooked(journal);
  const cls: RepairClass = period.cls ?? verdict.cls;
  const cause = misbooked ? 'post-close-misbooked' : verdict.cause;
  return {
    key: keyOf(journal.id), cls, action: RETAG, cause, choices: period.cls ? undefined : verdict.choices,
    fingerprint: rowFingerprint(cls, RETAG, {
      cause, status: journal.status, date: journal.date, stored: stored.id, target: target?.id ?? null,
      ledger: journal.ledger.map((r) => [r.id, r.accountId, r.debit.toFixed(2), r.credit.toFixed(2), r.fiscalYearId, r.date, r.isCancelled]),
    }),
    fiscalYear: stored.name, yearClosed: period.yearClosed,
    // The profit and loss of a misbooked journal belongs to the open year of its date, so its accounts stay in the proposal (question #17).
    originFiscalYear: misbooked ? target?.name ?? null : stored.name, originClosed: misbooked ? false : period.yearClosed,
    amount: sum(active(journal).filter((r) => r.fiscalYearId !== target?.id).map((r) => r.debit)),
    detail: detailOf(journal, cause),
    correction: misbooked ? await correctionOf(tx, journal) : undefined,
  };
}

/** Ledger rows without their journal: named, so the count of the health check can be explained. */
const goneRow = (journalId: string): RepairPlanRow => ({
  key: keyOf(journalId), cls: 'handled-elsewhere', action: RETAG, cause: 'journal-gone', fingerprint: rowFingerprint('handled-elsewhere', RETAG, journalId),
  fiscalYear: null, yearClosed: false, originFiscalYear: null, originClosed: false, amount: null,
  detail: { document: journalId, note: 'the journal of these ledger rows is gone: e2-orphan-ale-repair' },
});

/** Every journal booked to another year than that of its date, classified. Reads only, without locks. */
export async function planFiscalYearRetag(tx: Tx, scope: RetagScope = {}): Promise<RepairPlanRow[]> {
  const { journals, gone } = await loadRetagJournals(tx, scope);
  const rows: RepairPlanRow[] = [];
  for (const journal of journals) rows.push(await planRow(tx, journal));
  return [...rows, ...gone.map(goneRow)];
}

/** The rows that move: taken out of the old year and put into the new one, so the effective CSV shows the profit of both. */
export async function previewFiscalYearRetag(tx: Tx, { row }: ApprovedRow): Promise<EffectiveLine[]> {
  const { journals: [journal] } = await loadRetagJournals(tx, { journalIds: [journalIdOf(row.key)] });
  const { stored, target } = journal;
  if (!target) return [];
  return movingRows(journal).filter((r) => !r.isCancelled).flatMap((r) => {
    const line = { accountNumber: r.accountNumber, accountName: r.accountName, rootType: r.rootType, party: r.partyName };
    return [
      { ...line, debit: r.credit, credit: r.debit, fiscalYear: stored.name },
      { ...line, debit: r.debit, credit: r.credit, fiscalYear: target.name },
    ];
  });
}

/**
 * Fiscal years first, as a year close takes them, then the journals and their ledger rows: a close that
 * is running ends before the fingerprints are read again. No account is locked, no balance moves.
 */
async function lockJournals(tx: Tx, journalIds: readonly string[]): Promise<void> {
  const ids = [...journalIds];
  const dated = await tx.$queryRaw<{ date: Date; fiscalYearId: string }[]>`
    SELECT date, fiscal_year_id AS "fiscalYearId" FROM journal_entries WHERE id = ANY(${ids}::text[])
    UNION SELECT date, fiscal_year_id FROM accounting_ledger_entries WHERE reference_type = 'JournalEntry' AND reference_id = ANY(${ids}::text[])`;
  const days = new Map(dated.map((r) => [businessDay(r.date), r.date]));
  const years = new Set(dated.map((r) => r.fiscalYearId));
  for (const date of days.values()) {
    const year = await fiscalYearOn(tx, date);
    if (year) years.add(year.id);
  }
  await tx.$queryRaw`SELECT id FROM fiscal_years WHERE id = ANY(${[...years]}::text[]) ORDER BY id FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM accounting_ledger_entries WHERE reference_type = 'JournalEntry' AND reference_id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
}

interface Move {
  journalId: string;
  aleIds: readonly string[];
  from: string;
  to: string;
}

/** Moves exactly this journal and these ledger rows from the one year to the other. */
async function moveYear(tx: Tx, { journalId, aleIds, from, to }: Move): Promise<void> {
  const journal = await tx.journalEntry.updateMany({ where: { id: journalId, fiscalYearId: from }, data: { fiscalYearId: to } });
  const ledger = await tx.accountingLedgerEntry.updateMany({
    where: { id: { in: [...aleIds] }, referenceType: 'JournalEntry', referenceId: journalId, fiscalYearId: from }, data: { fiscalYearId: to },
  });
  if (journal.count !== 1 || ledger.count !== aleIds.length) {
    throw new Error(`Journal ${journalId} changed under the lock: ${journal.count} journal and ${ledger.count} of ${aleIds.length} ledger rows left to move`);
  }
}

/** The journal and all its ledger rows, as the audit row keeps them; an undo finds them unchanged or refuses. */
async function stateOf(tx: Tx, journalId: string): Promise<Record<string, unknown> | null> {
  const journal = await tx.journalEntry.findUnique({ where: { id: journalId }, select: { status: true, date: true, fiscalYearId: true } });
  if (!journal) return null;
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journalId }, orderBy: { id: 'asc' },
    select: { id: true, date: true, fiscalYearId: true, accountId: true, partyId: true, debit: true, credit: true, isCancelled: true },
  });
  return { ...journal, ledger };
}

async function applyRetag(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<{ journalIds: string[] }> {
  const id = journalIdOf(row.key);
  const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id }, select: { date: true, fiscalYearId: true } });
  const rows = await ledgerRowsOf(tx, [id]);
  await assertRepairPeriodsOpen(tx, periodRefs(journal, rows));
  const target = await fiscalYearOn(tx, journal.date);
  if (!target) throw new Error(`No fiscal year holds the date of journal ${id}`);
  const from = journal.fiscalYearId;
  const aleIds = rows.filter((r) => r.fiscalYearId === from).map((r) => r.id);
  const before = await stateOf(tx, id);
  await moveYear(tx, { journalId: id, aleIds, from, to: target.id });
  await recordRepairItem(tx, ctx, {
    action: RETAG, entityType: 'JournalEntry', entityId: id, before, after: await stateOf(tx, id),
    undo: { kind: 'restore-columns', fiscalYearId: from, aleIds },
  });
  return { journalIds: [id] };
}

export function fiscalYearRetagStep(): RepairStep {
  const idsOf = (items: readonly ApprovedRow[]): string[] => items.map((i) => journalIdOf(i.row.key));
  return {
    ledger: true,
    journalIds: (item) => idsOf([item]),
    lock: (tx, items) => lockJournals(tx, idsOf(items)),
    current: async (tx, items) => new Map((await planFiscalYearRetag(tx, { journalIds: idsOf(items) })).map((r) => [r.key, r.fingerprint])),
    apply: applyRetag,
  };
}

/** What the audit row says about the way back. */
function wayBack(item: RepairItemRecord): { fiscalYearId: string; aleIds: string[] } {
  const undo: Record<string, unknown> = item.undo ?? {};
  const { fiscalYearId, aleIds } = undo;
  if (typeof fiscalYearId !== 'string' || !Array.isArray(aleIds) || !aleIds.every((id): id is string => typeof id === 'string')) {
    throw new Error(`The audit row of ${item.entityId} names no fiscal year to restore`);
  }
  return { fiscalYearId, aleIds };
}

/** Undo kind `restore-columns`: the old year again, while the journal and all its ledger rows are as the move left them. */
export const restoreFiscalYear: UndoHandler = {
  periods: async (tx, item) => {
    const journal = await tx.journalEntry.findUnique({ where: { id: item.entityId }, select: { date: true, fiscalYearId: true } });
    const rows = await tx.accountingLedgerEntry.findMany({ where: { referenceType: 'JournalEntry', referenceId: item.entityId }, select: { date: true, fiscalYearId: true } });
    return journal ? [...periodRefs(journal, rows), { date: journal.date, fiscalYearId: wayBack(item).fiscalYearId }] : rows;
  },
  lock: (tx, items) => lockJournals(tx, items.map((i) => i.entityId)),
  current: (tx, item) => stateOf(tx, item.entityId),
  undo: async (tx, item) => {
    const { fiscalYearId: to, aleIds } = wayBack(item);
    const { fiscalYearId: from } = await tx.journalEntry.findUniqueOrThrow({ where: { id: item.entityId }, select: { fiscalYearId: true } });
    await moveYear(tx, { journalId: item.entityId, aleIds, from, to });
  },
};
