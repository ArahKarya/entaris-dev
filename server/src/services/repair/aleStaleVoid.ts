// Active ledger rows of a journal that is Cancelled or Draft (E2-R3, E2-R14; plan step 11, PR-11.L1).
// Core of scripts/repair/e11-ale-stale-void.ts. The journal and its source document are the truth
// (question #4): the rows are cancelled in place and the stored balances move by the same amounts. No
// journal is posted and no date changes. Every doubt is left to a person: rows another journal already
// cancels out, a document in force or unknown, a document with ledger rows of its own, cash and bank
// rows, a manual draft, and a party or register that would end further from its subledger. The last one
// takes a decision, `skip` unless the accountant writes `apply`: an opposite error of the same party may hide
// the row (oppositeErrors.ts), and then neither would ever be repaired.
//
// The rows are judged in key order and each one accepted counts for the next, because two voids that
// each narrow the difference of a party can overshoot together. The corrections proposed for closed
// years come after them, each counting for the next. The effective CSV judges the rows to write under
// the decisions, and the apply its batch, the same way on the ledger of that moment.

import { Prisma } from '@prisma/client';
import { applyAccountImpacts, computeImpactDecimal } from '../../utils/accountBalance';
import { businessDay, fiscalYearOn, holdFiscalYear, type PeriodRef } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import type { AleMismatchScope } from '../ledger/aleSyncCheck';
import {
  activeLedgerRows, bankEffects, inventoryDifferences, isNeutralized, loadStaleJournals, netByAccount, type StaleJournal, type StaleLedgerRow,
} from './aleStaleFacts';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep } from './repairBatch';
import { loadMoneyAccountIds } from './repairCash';
import type { CorrectionLine } from './repairCorrections';
import {
  impactFacts, loadPartyBaseline, loadRegisterBaseline, partyImpactOf, registerImpactOf, worsens,
  type ImpactLine, type ImpactRow, type PartyBaseline, type RegisterBaseline,
} from './repairImpact';
import type { EffectiveLine } from './repairManifest';
import {
  PERIOD_STEPS, approvedStateOf, assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint, type ApprovedImpact, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx,
} from './repairPlan';
import type { UndoHandler } from './repairUndo';

export const ALE_STALE_VOID_SCRIPT = 'e11-ale-stale-void';
const VOID_ALE = 'void-ale';

export type StaleVoidCause =
  | 'cancelled-active-ale' | 'draft-with-ale' // nothing speaks against the void
  | 'legacy-stt-pair' | 'legacy-cxl-other' | 'already-neutral' | 'reversal-differs'
  | 'source-active' | 'source-unknown' | 'doc-typed-ale' | 'impact-worse' | 'manual-draft' | 'cash-lines';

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
  /** The document also has active ledger rows of its own type, which may already take these back. */
  documentTyped: boolean;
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
  if (f.documentTyped) return review('doc-typed-ale');
  // Before the impact: two stale journals of a party can hide each other (an invoice and its payment), and then only a decision gets one of them out.
  if (f.documentType === null && f.status === 'Draft') return review('manual-draft', ['skip', VOID_ALE]);
  if (f.cash) return review('cash-lines', ['skip', 'apply']);
  if (f.worse) return review('impact-worse', ['skip', 'apply']);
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
  'doc-typed-ale': 'its document also has ledger rows of its own type (document_ledger), judge both together',
  'impact-worse': 'a void would widen the difference of a party or register (if_apply): apply only when the opposite error (opposite_rows) is repaired as well, before or after',
  'manual-draft': 'void-ale, or submit the draft from the Journal menu',
  'cash-lines': 'apply only when the bank statement does not show the money',
};

/** `impact-worse` in a period that takes no decision: `if_apply` is not there to follow. */
function worseNote(cls: RepairClass): string | null {
  const step = PERIOD_STEPS[cls];
  if (!step) return null;
  const first = cls === 'closed-year' ? 'where that row takes a decision, repair it first and a new dry run proposes a correction here; otherwise ' : '';
  return `a void would widen the difference of a party or register, because an opposite error (opposite_rows) may hide it: ${first}${step}`;
}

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

const isResult = (row: StaleLedgerRow): boolean => row.rootType === 'REVENUE' || row.rootType === 'EXPENSE';

interface Origin {
  fiscalYear: string | null;
  closed: boolean;
  /** Income and expense in open and in closed years: one correction cannot serve both. */
  split: boolean;
}

/**
 * The year the error comes from: that of the income and expense rows, because a year close adds them up
 * by the year each row is stamped with and only a closed year took them to Retained Earnings (question #17).
 */
function originOf({ ledger }: StaleJournal, period: PeriodStatus): Origin {
  const result = ledger.filter(isResult);
  const closed = (result.length > 0 ? result : ledger).find((r) => r.yearClosed);
  if (result.length === 0) return { fiscalYear: closed?.fiscalYearName ?? period.fiscalYear, closed: period.yearClosed, split: false };
  return { fiscalYear: (closed ?? result[0]).fiscalYearName, closed: closed !== undefined, split: closed !== undefined && result.some((r) => !r.yearClosed) };
}

/** A correction of today that takes the rows back, one line per account and party; none when they do not balance or the origin is split. */
function correctionOf(journal: StaleJournal, origin: Origin, roles: PartyBaseline['roles']): CorrectionLine[] {
  const zero = new Prisma.Decimal(0);
  const net = new Map<string, { row: StaleLedgerRow; partyId: string | null; amount: Prisma.Decimal }>();
  for (const row of journal.ledger) {
    // Old rows can name a party on any account; a posting takes one only where the account has a party role.
    const partyId = roles.has(row.accountId) ? row.partyId : null;
    const key = `${row.accountNumber} ${partyId ?? ''}`;
    net.set(key, { row, partyId, amount: (net.get(key)?.amount ?? zero).plus(row.debit).minus(row.credit) });
  }
  const sums = [...net.values()];
  if (origin.split || !sums.reduce((s, { amount }) => s.plus(amount), zero).isZero()) return [];
  return sums.filter(({ amount }) => !amount.isZero()).map(({ row, partyId, amount }) => ({
    kind: 'doc', accountNumber: row.accountNumber, debit: amount.isNeg() ? amount.neg() : zero, credit: amount.isNeg() ? zero : amount, partyCode: partyId,
    // An income or expense line of a closed year moves to Retained Earnings, which is not the account it empties.
    from: (row.retired && !(origin.closed && isResult(row))) || (roles.has(row.accountId) && partyId === null),
    memo: `Membalik ${journal.entryNumber}`,
  }));
}

/** What the void leaves of the differences between ledger and value book, by account id; only accounts of `inventory`. */
function inventoryAfter(inventory: Differences['inventory'], ledger: readonly StaleLedgerRow[]): Map<string, Prisma.Decimal> {
  return ledger.reduce((after, r) => {
    const held = after.get(r.accountId) ?? inventory.get(r.accountId);
    return held ? new Map([...after, [r.accountId, held.minus(r.debit).plus(r.credit)]]) : after;
  }, new Map<string, Prisma.Decimal>());
}

/** The inventory accounts of the row, before and after, and whether one moves away from its value book (11.I2 aligns it). */
function inventoryEffect(inventory: Differences['inventory'], ledger: readonly StaleLedgerRow[]): { text: string | null; grows: boolean } {
  const numbers = new Map(ledger.map((r) => [r.accountId, r.accountNumber]));
  const accounts = [...inventoryAfter(inventory, ledger)].map(([id, after]) => ({ number: numbers.get(id), before: inventory.get(id) ?? after, after }));
  return {
    text: accounts.map((a) => `${a.number} ${a.before.toFixed(2)} -> ${a.after.toFixed(2)}`).join(', ') || null,
    grows: accounts.some((a) => a.after.abs().gt(a.before.abs())),
  };
}

/** The columns the accountant reads. */
function detailOf(journal: StaleJournal, { cls, cause }: { cls: RepairClass; cause: StaleVoidCause }, shown: { bank: string | undefined; inventory: Differences['inventory']; worse: boolean; split: boolean }): RepairPlanRow['detail'] {
  const { ledger, document: source, counterparts, documentLedger } = journal;
  const stock = inventoryEffect(shown.inventory, ledger);
  const notes = [
    (cause === 'impact-worse' ? worseNote(cls) : null) ?? WAY_OUT[cause],
    shown.worse && cause !== 'impact-worse' ? 'a void widens the difference of a party or register, see impact' : null,
    stock.grows ? 'a void takes the inventory ledger away from the value book (inventory_effect), e11-inventory-gl-align has to follow' : null,
    shown.split ? 'income or expense in open and in closed years, write the correction per year by hand' : null,
  ].filter((n) => n);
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
    bank_effect: shown.bank ?? null,
    inventory_effect: stock.text,
    document_ledger: documentLedger.map((g) => `${g.referenceType} ${g.fiscalYearName} ${g.rows} rows D ${g.debit.toFixed(2)} C ${g.credit.toFixed(2)}`).join(', ') || null,
    note: notes.join('; ') || null,
  };
}

/** Ledger minus subledger, register and value book, as they stand when a row is judged. */
interface Differences {
  parties: PartyBaseline;
  registers: RegisterBaseline;
  /** By account id; empty where nobody reads it. */
  inventory: ReadonlyMap<string, Prisma.Decimal>;
}

interface Candidate {
  journal: StaleJournal;
  change: { lines: ImpactLine[] };
  period: PeriodStatus;
  cash: boolean;
  bank: string | undefined;
}

const impactOn = ({ parties, registers }: Differences, { change }: Candidate): ImpactRow[] =>
  [...partyImpactOf(parties, change), ...registerImpactOf(registers, change)];

/** `approved`: impact of the row in the approved plan. One that widened a difference there may still do so or no longer. */
function planRow({ journal, period, cash, bank }: Candidate, impact: ImpactRow[], at: Differences, approved?: ApprovedImpact): RepairPlanRow {
  const { document: source, ledger, counterparts } = journal;
  const worse = worsens(impact);
  const wasWorse = approved !== undefined && worsens(approved.impact);
  const verdict = classifyStaleVoid({
    status: journal.status, legacyPair: journal.cause === 'legacy-stt-pair', documentType: source?.type ?? null, documentActive: source?.active ?? null,
    neutralized: isNeutralized(journal), reversed: counterparts.some((c) => c.reversal), documentTyped: journal.documentLedger.length > 0, worse: worse || approved?.cause === 'impact-worse', cash,
  });
  // The pair of an STT is e1-stt-cancel-model's in a closed year too: it changes a status there, no amount.
  const cls = verdict.cls === 'handled-elsewhere' ? verdict.cls : period.cls ?? verdict.cls;
  const origin = originOf(journal, period);
  const proposes = cls === 'closed-year' && VOIDABLE.includes(verdict.cause) && !worse;
  return {
    key: keyOf(journal.id), cls, action: VOID_ALE, cause: verdict.cause, choices: period.cls ? undefined : verdict.choices,
    // Neither the amounts of the impact nor the counterparts: a row written before this one moves them, and `cause` and `worse` tell when that
    // matters. Only a decision to widen a difference is one about its amounts, those the approved plan showed.
    fingerprint: rowFingerprint(cls, VOID_ALE, {
      cause: verdict.cause, worse: worse || wasWorse, status: journal.status, date: journal.date, fiscalYearId: journal.fiscalYearId,
      source: source && { type: source.type, id: source.id, active: source.active },
      ledger: ledger.map((r) => [r.id, r.accountId, r.partyId, r.debit.toFixed(2), r.credit.toFixed(2), r.fiscalYearId, r.date]),
      ...(verdict.cause === 'impact-worse' ? { widens: impactFacts(approved?.impact ?? impact) } : {}),
    }),
    fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: origin.fiscalYear, originClosed: origin.closed,
    amount: ledger.reduce((sum, r) => sum.plus(r.debit), new Prisma.Decimal(0)),
    impact, approvedImpact: approved?.impact,
    detail: detailOf(journal, { cls, cause: verdict.cause }, { bank, inventory: at.inventory, worse, split: proposes && origin.split }),
    correction: proposes ? correctionOf(journal, origin, at.parties.roles) : undefined,
  };
}

/** The differences as they stand once the row is written, or its correction posted. */
function afterRow(at: Differences, impact: readonly ImpactRow[], { ledger }: StaleJournal): Differences {
  const moved = <B extends PartyBaseline | RegisterBaseline>(baseline: B): B =>
    ({ ...baseline, differences: new Map([...baseline.differences, ...impact.map((i) => [`${i.role}|${i.key}`, i.after] as const)]) });
  return { parties: moved(at.parties), registers: moved(at.registers), inventory: new Map([...at.inventory, ...inventoryAfter(at.inventory, ledger)]) };
}

interface JudgeOptions {
  now: Date;
  /** Whether the row will be written: then it counts for those after it. */
  written: (row: RepairPlanRow) => boolean;
  /** Row key -> what the approved plan showed. */
  approved?: ReadonlyMap<string, ApprovedImpact>;
  /** Reads the value book for the CSV. */
  inventory?: boolean;
}

/** The journals with all that is read about each, those of closed years last: a proposal counts after every row this script writes. */
async function loadCandidates(tx: Tx, scope: AleMismatchScope): Promise<Candidate[]> {
  const journals = await loadStaleJournals(tx, scope);
  if (journals.length === 0) return [];
  const cash = await loadMoneyAccountIds(tx);
  const bank = await bankEffects(tx, journals.flatMap((j) => j.ledger), cash);
  const found: Candidate[] = [];
  for (const journal of journals) {
    const lines = takenOff(journal.ledger).map((r) => ({ accountId: r.accountId, partyId: r.partyId, debit: r.debit.toFixed(2), credit: r.credit.toFixed(2) }));
    found.push({
      journal, change: { lines }, period: await periodStatusNoLock(tx, periodRefs(journal, journal.ledger)),
      cash: journal.ledger.some((r) => cash.has(r.accountId)), bank: bank.get(journal.id),
    });
  }
  const closed = (c: Candidate): boolean => c.period.cls === 'closed-year';
  return [...found.filter((c) => !closed(c)), ...found.filter(closed)];
}

/** Judges the journals of `scope` in key order, each on the differences the rows before it leave. */
async function judge(tx: Tx, scope: AleMismatchScope, { now, written, approved, inventory }: JudgeOptions): Promise<RepairPlanRow[]> {
  const candidates = await loadCandidates(tx, scope);
  if (candidates.length === 0) return [];
  const changes = candidates.map((c) => c.change);
  let at: Differences = {
    parties: await loadPartyBaseline(tx, changes), registers: await loadRegisterBaseline(tx, changes, { now }),
    inventory: inventory ? await inventoryDifferences(tx, candidates.flatMap((c) => c.journal.ledger)) : new Map(),
  };
  const rows: RepairPlanRow[] = [];
  for (const candidate of candidates) {
    const impact = impactOn(at, candidate);
    const row = planRow(candidate, impact, at, approved?.get(keyOf(candidate.journal.id)));
    rows.push(row);
    if (written(row) || row.correction?.length) at = afterRow(at, impact, candidate.journal);
  }
  return rows;
}

/** Every Cancelled or Draft journal with active ledger rows, classified. Reads only, without locks. `approved`: PlanInput.approved. */
export function planAleStaleVoid(tx: Tx, now: Date, scope: AleMismatchScope = {}, approved?: ReadonlyMap<string, ApprovedImpact>): Promise<RepairPlanRow[]> {
  return judge(tx, scope, { now, approved, written: (row) => row.cls === 'repair', inventory: true });
}

const idsOf = (items: readonly ApprovedRow[]): string[] => items.map((i) => journalIdOf(i.row.key));
const isWorse = (row: RepairPlanRow): boolean => worsens(row.impact ?? []);

/**
 * The differences the rows to write leave under the decisions, which the plan does not know: a repair row
 * may be skipped and a decided one written. Refuses a row the plan did not show as widening a difference
 * and that does so now, because the apply would leave it alone.
 */
export async function impactAleStaleVoid(tx: Tx, items: readonly ApprovedRow[], now: Date): Promise<Map<string, readonly ImpactRow[]>> {
  const shown = new Set(items.filter((i) => isWorse(i.row)).map((i) => i.row.key));
  const rows = await judge(tx, { journalIds: idsOf(items) }, { now, written: () => true });
  const turned = rows.filter((r) => isWorse(r) && !shown.has(r.key)).map((r) => r.key);
  if (turned.length > 0) {
    throw new Error(`Refused: with these decisions the void would widen the difference of a party or register, decide skip for: ${turned.join(', ')}`);
  }
  return new Map(rows.map((r) => [r.key, r.impact ?? []]));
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
  return {
    ledger: true,
    journalIds: (item) => idsOf([item]),
    lock: (tx, items) => lockJournals(tx, idsOf(items)),
    current: async (tx, items) => {
      const planned = new Map(items.map((i) => [i.row.key, i.row.fingerprint]));
      const approved = new Map(items.map(({ row }) => [row.key, approvedStateOf(row)]));
      const rows = await judge(tx, { journalIds: idsOf(items) }, { now: clock(), approved, written: (row) => planned.get(row.key) === row.fingerprint });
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
