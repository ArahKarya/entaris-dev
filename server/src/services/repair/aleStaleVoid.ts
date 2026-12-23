// Active ledger rows of a journal that is Cancelled or Draft (E2-R3, E2-R14; plan step 11, PR-11.L1).
// Core of scripts/repair/e11-ale-stale-void.ts. The journal and its source document are the truth
// (question #4): the rows are cancelled in place and the stored balances move by the same amounts. No
// journal is posted and no date changes. Every doubt is left to a person: rows another journal already
// cancels out, a document in force or unknown, cash and bank rows, a manual draft, and a party or
// register that would end further from its subledger.
//
// The rows are judged in key order and each one accepted counts for the next, because two voids that
// each narrow the difference of a party can overshoot together. The apply judges its batch the same way
// on the ledger of that moment.

import { Prisma } from '@prisma/client';
import { applyAccountImpacts, computeImpactDecimal } from '../../utils/accountBalance';
import { businessDay, fiscalYearOn, holdFiscalYear, type PeriodRef } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { loadControlAccountMap } from '../ledger/accountGuard';
import type { AleMismatchScope } from '../ledger/aleSyncCheck';
import {
  activeLedgerRows, bankEffects, isNeutralized, loadStaleJournals, netByAccount, type StaleJournal, type StaleLedgerRow,
} from './aleStaleFacts';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep } from './repairBatch';
import type { CorrectionLine } from './repairCorrections';
import {
  loadPartyBaseline, loadRegisterBaseline, partyImpactOf, registerImpactOf, worsens, type ImpactRow, type PartyBaseline, type RegisterBaseline,
} from './repairImpact';
import type { EffectiveLine } from './repairManifest';
import { assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandler } from './repairUndo';

export const ALE_STALE_VOID_SCRIPT = 'e11-ale-stale-void';
const VOID_ALE = 'void-ale';

export type StaleVoidCause =
  | 'cancelled-active-ale' | 'draft-with-ale' // nothing speaks against the void
  | 'legacy-stt-pair' | 'legacy-cxl-other' | 'already-neutral' | 'reversal-differs'
  | 'source-active' | 'source-unknown' | 'impact-worse' | 'manual-draft' | 'cash-lines';

/** What decides about one journal, its period aside. */
export interface StaleVoidFacts {
  status: string;
  /** Cancelled the old way: a Submitted "<number>-CXL" and no link to it. */
  legacyPair: boolean;
  documentType: string | null;
  /** As JournalSourceDocument.active; ignored without a document. */
  documentActive: boolean | null;
  neutralized: boolean;
  /** A reversal with active ledger rows exists. */
  reversed: boolean;
  worse: boolean;
  cash: boolean;
}

export interface StaleVoidVerdict {
  cls: Extract<RepairClass, 'repair' | 'review' | 'handled-elsewhere'>;
  cause: StaleVoidCause;
  choices?: readonly string[];
}

/** Class of one journal; the first rule that holds wins. */
export function classifyStaleVoid(f: StaleVoidFacts): StaleVoidVerdict {
  const review = (cause: StaleVoidCause, choices?: readonly string[]): StaleVoidVerdict => ({ cls: 'review', cause, choices });
  if (f.legacyPair) return f.documentType === 'GoodsReceipt' ? { cls: 'handled-elsewhere', cause: 'legacy-stt-pair' } : review('legacy-cxl-other');
  if (f.neutralized) return review('already-neutral');
  if (f.reversed) return review('reversal-differs');
  // A cash book journal is cancelled from the Journal menu and its draft stays posted: its own status counts, and its cash rows ask for a decision.
  const cashBook = f.documentType === 'CashBookDraft' && f.cash;
  if (f.documentType !== null && f.documentActive !== false && !cashBook) return review(f.documentActive ? 'source-active' : 'source-unknown');
  if (f.worse) return review('impact-worse');
  if (f.documentType === null && f.status === 'Draft') return review('manual-draft', ['skip', VOID_ALE]);
  if (f.cash) return review('cash-lines', ['skip', 'apply']);
  return { cls: 'repair', cause: f.status === 'Draft' ? 'draft-with-ale' : 'cancelled-active-ale' };
}

/** What the reader of the CSV can do about a row this script leaves alone. */
const WAY_OUT: Partial<Record<StaleVoidCause, string>> = {
  'legacy-stt-pair': 'repaired by e1-stt-cancel-model',
  'legacy-cxl-other': 'cancelled by its -CXL journal, a void would take it back twice',
  'already-neutral': 'another journal cancels it out, a void would take it back twice',
  'reversal-differs': 'its reversal has other amounts, correct the rest with e11-correction-journals',
  'source-active': 'its document is in force, check the document first',
  'source-unknown': 'its document does not tell; run e1-journal-source-backfill when the journal has no source type',
  'impact-worse': 'a void would widen the difference of a party or register',
  'manual-draft': 'void-ale, or submit the draft from the Journal menu',
  'cash-lines': 'apply only when the bank statement does not show the money',
};

/** Causes whose rows would be voided if their period were open: only those get a correction proposal. */
const VOIDABLE: readonly StaleVoidCause[] = ['cancelled-active-ale', 'draft-with-ale', 'cash-lines'];

const keyOf = (journalId: string): string => `JE-${journalId}`;
const journalIdOf = (key: string): string => key.slice('JE-'.length);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The rows with their sides swapped: what taking them off does to the ledger. */
const takenOff = <T extends Pick<StaleLedgerRow, 'debit' | 'credit'>>(rows: readonly T[]): T[] =>
  rows.map((r) => ({ ...r, debit: r.credit, credit: r.debit }));

/** The journal and every ledger row, each with its date and stored fiscal year (plan §2.4). */
const periodRefs = (journal: PeriodRef, rows: readonly PeriodRef[]): PeriodRef[] =>
  [journal, ...rows].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));

/** A correction of today that takes the rows back, one line per account and party; none when they do not balance. */
function correctionOf(journal: StaleJournal, parties: PartyBaseline): CorrectionLine[] {
  const zero = new Prisma.Decimal(0);
  const net = new Map<string, { row: StaleLedgerRow; amount: Prisma.Decimal }>();
  for (const row of journal.ledger) {
    const key = `${row.accountNumber} ${row.partyId ?? ''}`;
    net.set(key, { row, amount: (net.get(key)?.amount ?? zero).plus(row.debit).minus(row.credit) });
  }
  const sums = [...net.values()];
  if (!sums.reduce((s, { amount }) => s.plus(amount), zero).isZero()) return [];
  return sums.filter(({ amount }) => !amount.isZero()).map(({ row, amount }) => ({
    kind: 'doc', accountNumber: row.accountNumber, debit: amount.isNeg() ? amount.neg() : zero, credit: amount.isNeg() ? zero : amount,
    partyCode: row.partyId, from: row.retired || (parties.roles.has(row.accountId) && row.partyId === null),
    memo: `Membalik ${journal.entryNumber}`,
  }));
}

/** The columns the accountant reads. */
function detailOf(journal: StaleJournal, cause: StaleVoidCause, bank: string | undefined): RepairPlanRow['detail'] {
  const { ledger, document: source, counterparts } = journal;
  const balances = new Map<string, Prisma.Decimal>();
  for (const r of takenOff(ledger)) {
    balances.set(r.accountNumber, (balances.get(r.accountNumber) ?? new Prisma.Decimal(0)).plus(computeImpactDecimal(r.rootType, r.debit, r.credit)));
  }
  const amounts = (net: ReadonlyMap<string, Prisma.Decimal>): string => [...net].map(([number, amount]) => `${number} ${amount.toFixed(2)}`).join(', ');
  const net = netByAccount([...ledger, ...counterparts.flatMap((c) => c.ledger)]);
  return {
    document: journal.entryNumber,
    date: businessDay(journal.date),
    accounts: ledger.map((r) => `${r.accountNumber} ${r.debit.isZero() ? `C ${r.credit.toFixed(2)}` : `D ${r.debit.toFixed(2)}`}`).join(', '),
    party: [...new Set(ledger.flatMap((r) => r.partyName ?? []))].join(', ') || null,
    status: journal.status,
    ledger_years: [...new Set(ledger.map((r) => r.fiscalYearName))].sort().join(', '),
    source: source ? [source.type, source.number, source.status].filter((v) => v !== null).join(' ') : 'none',
    counterparts: counterparts.map((c) => `${c.entryNumber} ${c.status}`).join(', ') || null,
    net_with_counterparts: counterparts.length > 0 ? amounts(net) || '0.00' : null,
    balance_effect: amounts(new Map([...balances].sort(([a], [b]) => byText(a, b)))),
    bank_effect: bank ?? null,
    note: WAY_OUT[cause] ?? null,
  };
}

interface Judged {
  impact: ImpactRow[];
  parties: PartyBaseline;
  cash: ReadonlySet<string>;
  bank: string | undefined;
}

async function planRow(tx: Tx, journal: StaleJournal, { impact, parties, cash, bank }: Judged): Promise<RepairPlanRow> {
  const { document: source, ledger, counterparts } = journal;
  const verdict = classifyStaleVoid({
    status: journal.status, legacyPair: journal.cause === 'legacy-stt-pair', documentType: source?.type ?? null, documentActive: source?.active ?? null,
    neutralized: isNeutralized(journal), reversed: counterparts.some((c) => c.reversal), worse: worsens(impact),
    cash: ledger.some((r) => cash.has(r.accountId)),
  });
  const period = await periodStatusNoLock(tx, periodRefs(journal, ledger));
  // The pair of an STT is e1-stt-cancel-model's in a closed year too: it changes a status there, no amount.
  const cls = verdict.cls === 'handled-elsewhere' ? verdict.cls : period.cls ?? verdict.cls;
  const closedYear = ledger.find((r) => r.yearClosed)?.fiscalYearName;
  return {
    key: keyOf(journal.id), cls, action: VOID_ALE, cause: verdict.cause, choices: period.cls ? undefined : verdict.choices,
    // Neither the impact nor the counterparts: a row written before this one moves them, and the cause tells when that matters.
    fingerprint: rowFingerprint(cls, VOID_ALE, {
      cause: verdict.cause, status: journal.status, date: journal.date, fiscalYearId: journal.fiscalYearId,
      source: source && { type: source.type, id: source.id, active: source.active },
      ledger: ledger.map((r) => [r.id, r.accountId, r.partyId, r.debit.toFixed(2), r.credit.toFixed(2), r.fiscalYearId, r.date]),
    }),
    fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
    originFiscalYear: closedYear ?? period.fiscalYear, originClosed: period.yearClosed,
    amount: ledger.reduce((sum, r) => sum.plus(r.debit), new Prisma.Decimal(0)),
    impact,
    detail: detailOf(journal, verdict.cause, bank),
    correction: cls === 'closed-year' && VOIDABLE.includes(verdict.cause) ? correctionOf(journal, parties) : undefined,
  };
}

/** The differences as they stand once the row is written. */
const afterRow = <B extends PartyBaseline | RegisterBaseline>(baseline: B, impact: readonly ImpactRow[]): B =>
  ({ ...baseline, differences: new Map([...baseline.differences, ...impact.map((i) => [`${i.role}|${i.key}`, i.after] as const)]) });

/** Judges the journals of `scope` in key order; a row that `written` accepts counts for those after it. */
async function judge(tx: Tx, scope: AleMismatchScope, now: Date, written: (row: RepairPlanRow) => boolean): Promise<RepairPlanRow[]> {
  const journals = await loadStaleJournals(tx, scope);
  if (journals.length === 0) return [];
  const changes = journals.map((j) => ({ lines: takenOff(j.ledger).map((r) => ({ accountId: r.accountId, partyId: r.partyId, debit: r.debit.toFixed(2), credit: r.credit.toFixed(2) })) }));
  const cash = new Set([...await loadControlAccountMap(tx, ['CASH'])].filter(([, kinds]) => kinds.includes('CASH')).map(([id]) => id));
  const bank = await bankEffects(tx, journals.flatMap((j) => j.ledger), cash);
  let parties = await loadPartyBaseline(tx, changes);
  let registers = await loadRegisterBaseline(tx, changes, { now });
  const rows: RepairPlanRow[] = [];
  for (const [i, journal] of journals.entries()) {
    const [party, register] = [partyImpactOf(parties, changes[i]), registerImpactOf(registers, changes[i])];
    const row = await planRow(tx, journal, { impact: [...party, ...register], parties, cash, bank: bank.get(journal.id) });
    rows.push(row);
    if (!written(row)) continue;
    parties = afterRow(parties, party);
    registers = afterRow(registers, register);
  }
  return rows;
}

/** Every Cancelled or Draft journal with active ledger rows, classified. Reads only, without locks. */
export function planAleStaleVoid(tx: Tx, now: Date, scope: AleMismatchScope = {}): Promise<RepairPlanRow[]> {
  return judge(tx, scope, now, (row) => row.cls === 'repair');
}

/** The rows the void takes off the ledger, sides swapped, for the effective CSV. */
export async function previewAleStaleVoid(tx: Tx, { row }: ApprovedRow): Promise<EffectiveLine[]> {
  return takenOff(await activeLedgerRows(tx, [journalIdOf(row.key)])).map((r) => ({
    accountNumber: r.accountNumber, accountName: r.accountName, rootType: r.rootType, debit: r.debit, credit: r.credit, party: r.partyName, fiscalYear: r.fiscalYearName,
  }));
}

/** Fiscal years first, as a year close takes them, then the journals, their ledger rows and the accounts (step 4 of stockLocks.ts). */
async function lockJournals(tx: Tx, journalIds: readonly string[]): Promise<void> {
  const ids = [...journalIds];
  const dated = await tx.$queryRaw<{ date: Date; fiscalYearId: string; accountId: string | null }[]>`
    SELECT date, fiscal_year_id AS "fiscalYearId", NULL AS "accountId" FROM journal_entries WHERE id = ANY(${ids}::text[])
    UNION SELECT date, fiscal_year_id, account_id FROM accounting_ledger_entries WHERE reference_type = 'JournalEntry' AND reference_id = ANY(${ids}::text[])`;
  const years = new Set(dated.map((r) => r.fiscalYearId));
  for (const day of new Set(dated.map((r) => businessDay(r.date)))) {
    const fy = await fiscalYearOn(tx, new Date(`${day}T00:00:00.000Z`));
    if (fy) years.add(fy.id);
  }
  for (const id of [...years].sort()) await holdFiscalYear(tx, id, 'jurnal');
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM accounting_ledger_entries WHERE reference_type = 'JournalEntry' AND reference_id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  await lockAccounts(tx, dated.map((r) => r.accountId));
}

/** Sets the flag of exactly these rows and moves the stored balances of their accounts by the same amounts. */
async function setCancelled(tx: Tx, ids: readonly string[], cancelled: boolean): Promise<void> {
  const rows = await tx.$queryRaw<{ accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal }[]>`
    UPDATE accounting_ledger_entries SET is_cancelled = ${cancelled}
     WHERE id = ANY(${[...ids]}::text[]) AND is_cancelled = ${!cancelled}
    RETURNING account_id AS "accountId", debit, credit`;
  if (rows.length !== ids.length) throw new Error(`Ledger rows to void or reactivate changed under the lock: ${rows.length} of ${ids.length} left`);
  await applyAccountImpacts(tx, cancelled ? takenOff(rows) : rows);
}

/** The journal, its lines and all its ledger rows, as the audit row keeps them; an undo finds them unchanged or refuses. */
async function stateOf(tx: Tx, journalId: string): Promise<Record<string, unknown> | null> {
  const journal = await tx.journalEntry.findUnique({
    where: { id: journalId },
    select: { status: true, date: true, fiscalYearId: true, items: { orderBy: { id: 'asc' }, select: { accountId: true, partyId: true, debit: true, credit: true } } },
  });
  if (!journal) return null;
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journalId }, orderBy: { id: 'asc' },
    select: { id: true, date: true, fiscalYearId: true, accountId: true, partyId: true, debit: true, credit: true, isCancelled: true },
  });
  return { ...journal, ledger };
}

async function applyVoid(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<{ journalIds: string[] }> {
  const id = journalIdOf(row.key);
  const [journal, rows] = [await tx.journalEntry.findUniqueOrThrow({ where: { id }, select: { date: true, fiscalYearId: true } }), await activeLedgerRows(tx, [id])];
  await assertRepairPeriodsOpen(tx, periodRefs(journal, rows));
  const before = await stateOf(tx, id);
  const ids = rows.map((r) => r.id);
  await setCancelled(tx, ids, true);
  await recordRepairItem(tx, ctx, {
    action: VOID_ALE, entityType: 'JournalEntry', entityId: id, before, after: await stateOf(tx, id), undo: { kind: 'reactivate-ale', ids },
  });
  return { journalIds: [id] };
}

/** `clock` is only for tests; the register differences are read as of its day. */
export function aleStaleVoidStep(clock: () => Date = () => new Date()): RepairStep {
  const idsOf = (items: readonly ApprovedRow[]): string[] => items.map((i) => journalIdOf(i.row.key));
  return {
    ledger: true,
    journalIds: (item) => idsOf([item]),
    lock: (tx, items) => lockJournals(tx, idsOf(items)),
    current: async (tx, items) => {
      const planned = new Map(items.map((i) => [i.row.key, i.row.fingerprint]));
      const rows = await judge(tx, { journalIds: idsOf(items) }, clock(), (row) => planned.get(row.key) === row.fingerprint);
      return new Map(rows.map((r) => [r.key, r.fingerprint]));
    },
    apply: applyVoid,
  };
}

function reactivatedIds(item: RepairItemRecord): string[] {
  const ids = item.undo?.ids;
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) throw new Error(`The audit row of ${item.entityId} names no ledger rows to reactivate`);
  return ids;
}

/** Undo kind `reactivate-ale`: the same rows again, while the journal, its lines and all its ledger rows are as the void left them. */
export const reactivateAle: UndoHandler = {
  periods: async (tx, item) => {
    const journal = await tx.journalEntry.findUnique({ where: { id: item.entityId }, select: { date: true, fiscalYearId: true } });
    const rows = await tx.accountingLedgerEntry.findMany({ where: { id: { in: reactivatedIds(item) } }, select: { date: true, fiscalYearId: true } });
    return journal ? periodRefs(journal, rows) : rows;
  },
  lock: (tx, items) => lockJournals(tx, items.map((i) => i.entityId)),
  current: (tx, item) => stateOf(tx, item.entityId),
  undo: (tx, item) => setCancelled(tx, reactivatedIds(item), false),
};
