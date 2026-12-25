// Ledger rows of submitted journals rebuilt from the journal lines (E2-R3, E2-R14; plan step 11, PR-11.L2).
// Core of scripts/repair/e11-ale-resync.ts. The lines and the document are the truth (question #4): the
// active rows are cancelled in place, the rows of the lines written, and the stored balances move by the
// difference. No journal is posted and no date changes. Every doubt is left to a person: lines that do
// not balance, a document not in force or unknown or with ledger rows of its own, one half of a reversal
// pair, a party the lines do not name, cash and bank rows, and a party or register that would end
// further from its subledger. The last one takes a decision, `skip` unless the accountant writes `apply`: an
// opposite error of the same party may hide the row (oppositeErrors.ts), and then neither would ever be repaired.
//
// The rows are judged in key order and each one accepted counts for the next, because two journals that
// each narrow the difference of a party can overshoot together. The corrections proposed for closed
// years come after them, each counting for the next. The effective CSV judges the rows to write under
// the decisions, and the apply its batch, the same way on the ledger of that moment.

import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { applyAccountImpacts, computeImpactDecimal, type AccountImpactLine } from '../../utils/accountBalance';
import { businessDay, fiscalYearOn, holdFiscalYear, type PeriodRef } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import type { AleMismatchScope } from '../ledger/aleSyncCheck';
import { MANUAL_ADJUSTMENT_SOURCES } from '../ledger/partyAdjustments';
import { ledgerRowsForJournal } from '../ledger/postJournal';
import {
  changeOf, inventoryDifferences, lastReconciliations, loadMismatchedJournals, loadResyncJournals, netRows, takenOff,
  type LedgerRow, type MismatchedJournal, type ResyncJournal,
} from './aleResyncFacts';
import {
  loadOutstandingPreview, outstandingAfter, outstandingText, recalcOutstanding, restoreOutstanding, type OutstandingPreview, type StoredOutstanding,
} from './aleResyncOutstanding';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep } from './repairBatch';
import { loadMoneyAccountIds } from './repairCash';
import type { CorrectionKind, CorrectionLine } from './repairCorrections';
import {
  impactFacts, loadPartyBaseline, loadRegisterBaseline, partyImpactOf, registerImpactOf, worsens,
  type ImpactRow, type PartyBaseline, type PartyChange, type RegisterBaseline,
} from './repairImpact';
import type { EffectiveLine } from './repairManifest';
import {
  PERIOD_STEPS, approvedImpactsOf, approvedStateOf, assertRepairPeriodsOpen, periodStatusNoLock, rowFingerprint,
  type ApprovedImpact, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx,
} from './repairPlan';
import type { UndoHandler } from './repairUndo';

export const ALE_RESYNC_SCRIPT = 'e11-ale-resync';
const RESYNC_ALE = 'resync-ale';

export type ResyncCause =
  | 'no-ledger' | 'amount-differs' // nothing speaks against the resync
  | 'journal-year-differs' | 'lines-unbalanced' | 'reversal-pair' | 'source-inactive' | 'source-unknown'
  | 'doc-typed-ale' | 'party-unclear' | 'cash-reconciled' | 'cash-lines' | 'impact-worse';

/** What decides about one journal, its period aside. */
export interface ResyncFacts {
  cause: 'no-ledger' | 'amount-differs';
  /** The journal's stored year is not the one of its date. */
  otherYear: boolean;
  /** It has lines, and their debit is exactly their credit. */
  balanced: boolean;
  paired: boolean;
  documentType: string | null;
  /** As JournalSourceDocument.active; ignored without a document. */
  documentActive: boolean | null;
  documentTyped: boolean;
  partyUnclear: boolean;
  /** A cash or bank account among the lines or the active ledger rows. */
  cash: boolean;
  reconciled: boolean;
  worse: boolean;
}

export interface ResyncVerdict {
  cls: Extract<RepairClass, 'repair' | 'review' | 'handled-elsewhere'>;
  cause: ResyncCause;
  choices?: readonly string[];
}

/** Class of one journal; the first rule that holds wins. */
export function classifyResync(f: ResyncFacts): ResyncVerdict {
  const review = (cause: ResyncCause, choices?: readonly string[]): ResyncVerdict => ({ cls: 'review', cause, choices });
  if (f.otherYear) return { cls: 'handled-elsewhere', cause: 'journal-year-differs' };
  if (!f.balanced) return review('lines-unbalanced');
  if (f.paired) return review('reversal-pair');
  // A cash book journal is cancelled from the Journal menu and its draft stays posted: its own status, Submitted here, counts.
  const cashBook = f.documentType === 'CashBookDraft' && f.cash;
  if (f.documentType !== null && f.documentActive !== true && !cashBook) return review(f.documentActive === false ? 'source-inactive' : 'source-unknown');
  if (f.documentTyped) return review('doc-typed-ale');
  if (f.partyUnclear) return review('party-unclear');
  if (f.reconciled) return review('cash-reconciled');
  // Before the impact: an invoice and its payment, both without ledger rows, hide each other, and then only a decision gets one of them in.
  if (f.cash) return review('cash-lines', ['skip', 'apply']);
  if (f.worse) return review('impact-worse', ['skip', 'apply']);
  return { cls: 'repair', cause: f.cause };
}

/** What the reader of the CSV can do about a row this script leaves alone. */
const WAY_OUT: Partial<Record<ResyncCause, string>> = {
  'journal-year-differs': 'its fiscal year is not that of its date: e11-fiscal-year-retag first, then this script again; in a closed year write the correction by hand',
  'lines-unbalanced': 'its lines do not balance, so they cannot be the ledger',
  'reversal-pair': 'one half of a reversal pair, judge both journals together',
  'source-inactive': 'its document is cancelled, a draft, gone, or booked by another journal: the journal should not be in the ledger',
  'source-unknown': 'its document does not tell; run e1-journal-source-backfill when the journal has no source type',
  'doc-typed-ale': 'its document has ledger rows of its own type (document_ledger), the resync would count it twice',
  'party-unclear': 'a line names no party and the ledger rows of its account name several, or only some name one',
  'cash-reconciled': 'a ledger row is matched in a bank reconciliation, the resync would lose the match',
  'cash-lines': 'apply only when the bank statement shows the amounts of the lines',
  'impact-worse': 'the resync would widen the difference of a party or register (if_apply): apply only when the opposite error (opposite_rows) is repaired as well, before or after',
};

/** `impact-worse` in a period that takes no decision: `if_apply` is not there to follow. */
function worseNote(cls: RepairClass): string | null {
  const step = PERIOD_STEPS[cls];
  if (!step) return null;
  const first = cls === 'closed-year' ? 'where that row takes a decision, repair it first and a new dry run proposes a correction here; otherwise ' : '';
  return `the resync would widen the difference of a party or register, because an opposite error (opposite_rows) may hide it: ${first}${step}`;
}

/** Causes whose rows would be written if their period were open: only those get a correction proposal. */
const WRITABLE: readonly ResyncCause[] = ['no-ledger', 'amount-differs', 'cash-lines'];

const ZERO = new Prisma.Decimal(0);
const keyOf = (journalId: string): string => `JE-${journalId}`;
const journalIdOf = (key: string): string => key.slice('JE-'.length);
const idsOf = (items: readonly ApprovedRow[]): string[] => items.map((i) => journalIdOf(i.row.key));
const sumOf = (rows: readonly LedgerRow[], side: 'debit' | 'credit'): Prisma.Decimal => rows.reduce((sum, r) => sum.plus(r[side]), ZERO);

/** The journal and every ledger row, each with its date and stored fiscal year (plan §2.4). */
const periodRefs = (journal: PeriodRef, rows: readonly PeriodRef[]): PeriodRef[] =>
  [journal, ...rows].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));

/** The party subledgers follow the ledger rows of these journals (partyAdjustments.ts), and so does the stored outstanding. */
const adjustsParties = ({ sourceType }: Pick<ResyncJournal, 'sourceType'>): boolean => MANUAL_ADJUSTMENT_SOURCES.some((s) => s === sourceType);

const partyIdsOf = (rows: readonly { partyId?: string | null }[]): string[] => [...new Set(rows.flatMap((r) => r.partyId ?? []))].sort();

const isResult = (row: LedgerRow): boolean => row.rootType === 'REVENUE' || row.rootType === 'EXPENSE';

interface Origin {
  fiscalYear: string | null;
  closed: boolean;
  /** Income and expense of open and of closed years differ: one correction cannot serve both. */
  split: boolean;
}

/**
 * The year the error comes from: that of the income and expense that differ, because a year close adds them
 * up by the year each row is stamped with and only a closed year took them to Retained Earnings (question #17).
 */
function originOf(journal: MismatchedJournal, period: PeriodStatus): Origin {
  const differing = netRows(changeOf(journal), (r) => `${r.accountId} ${r.fiscalYearId}`).filter(isResult);
  const closed = differing.find((r) => r.yearClosed);
  if (differing.length === 0) return { fiscalYear: period.fiscalYear, closed: period.yearClosed, split: false };
  return { fiscalYear: (closed ?? differing[0]).fiscalYearName, closed: closed !== undefined, split: differing.some((r) => r.yearClosed !== differing[0].yearClosed) };
}

/** A correction of today for what the ledger rows lack, one line per account and party; none when it does not balance or the origin is split. */
function correctionOf(journal: MismatchedJournal, origin: Origin, roles: PartyBaseline['roles']): CorrectionLine[] {
  // Old rows can name a party on any account; a posting takes one only where the account has a party role.
  const change = changeOf(journal).map((r) => (roles.has(r.accountId) ? r : { ...r, partyId: null }));
  const lines = netRows(change, (r) => `${r.accountId} ${r.partyId ?? ''}`);
  if (origin.split || !sumOf(lines, 'debit').eq(sumOf(lines, 'credit'))) return [];
  // The impact of the row counts on a subledger that follows, which it does only for a journal posted as an adjustment.
  const followed = adjustsParties(journal) && lines.some((r) => r.partyId !== null && ['AR', 'AP'].includes(roles.get(r.accountId) ?? ''));
  const kind: CorrectionKind = followed ? 'party-adjust' : 'doc';
  return lines.map((r) => ({
    kind, accountNumber: r.accountNumber, debit: r.debit, credit: r.credit, partyCode: r.partyId,
    // An income or expense line of a closed year moves to Retained Earnings, which is not the account it empties.
    from: (r.retired && !(origin.closed && isResult(r))) || (roles.has(r.accountId) && r.partyId === null),
    memo: `Selisih buku besar ${journal.entryNumber}`,
  }));
}

/** Ledger minus subledger, register and value book, as they stand when a row is judged. */
interface Differences {
  parties: PartyBaseline;
  registers: RegisterBaseline;
  /** By account id; empty where nobody reads it. */
  inventory: ReadonlyMap<string, Prisma.Decimal>;
  /** Stored outstanding of the parties manual journals adjust; empty where nobody reads it. */
  outstanding: OutstandingPreview;
}

interface Candidate {
  journal: MismatchedJournal;
  change: PartyChange;
  /** Net change per account. */
  accounts: readonly LedgerRow[];
  period: PeriodStatus;
  /** Its cash and bank accounts, each with the day of the last completed reconciliation. */
  cash: ReadonlyMap<string, string | null>;
}

/** The inventory accounts of the row after it, by account id; only accounts of `inventory`. */
const inventoryAfter = (inventory: Differences['inventory'], accounts: readonly LedgerRow[]): Map<string, Prisma.Decimal> =>
  new Map(accounts.flatMap((r) => {
    const held = inventory.get(r.accountId);
    return held ? [[r.accountId, held.plus(r.debit).minus(r.credit)] as const] : [];
  }));

/** The parties of a manual journal after it, with their stored outstanding recalculated. */
const partiesAfter = ({ outstanding, parties }: Differences, { journal }: Candidate): OutstandingPreview =>
  (adjustsParties(journal) ? outstandingAfter(outstanding, changeOf(journal), parties.roles) : new Map());

const rowsText = (rows: readonly LedgerRow[]): string | null => rows.map((r) =>
  `${r.accountNumber} ${r.debit.isZero() ? `C ${r.credit.toFixed(2)}` : `D ${r.debit.toFixed(2)}`}${r.partyName ? ` (${r.partyName})` : ''}`).join(', ') || null;

/** The columns the accountant reads. */
function detailOf(c: Candidate, { cls, cause }: { cls: RepairClass; cause: ResyncCause }, at: Differences, { worse, noProposal }: { worse: boolean; noProposal: boolean }): RepairPlanRow['detail'] {
  const { inventory } = at;
  const { journal, accounts, cash } = c;
  const { lines, ledger, target, document: source, documentLedger } = journal;
  const stock = [...inventoryAfter(inventory, accounts)].map(([id, after]) => ({ number: accounts.find((r) => r.accountId === id)?.accountNumber, before: inventory.get(id) ?? after, after }));
  const notes = [
    (cause === 'impact-worse' ? worseNote(cls) : null) ?? WAY_OUT[cause],
    worse && cause !== 'impact-worse' ? 'the resync widens the difference of a party or register, see impact' : null,
    stock.some((a) => a.after.abs().gt(a.before.abs())) ? 'the resync takes the inventory ledger away from the value book (inventory_effect), e11-inventory-gl-align has to follow' : null,
    accounts.some((r) => r.retired) ? 'moves the balance of a group or inactive account, reclassify it with e11-correction-journals' : null,
    noProposal ? 'no correction proposed: the ledger rows do not balance, or income or expense of open and of closed years differ; write it by hand' : null,
  ].filter((n) => n);
  return {
    document: journal.entryNumber,
    date: businessDay(journal.date),
    accounts: rowsText(accounts),
    party: [...new Set([...target, ...ledger].flatMap((r) => r.partyName ?? []))].join(', ') || null,
    lines: rowsText(lines),
    ledger: rowsText(ledger),
    new_ledger: rowsText(target),
    ledger_years: [...new Set(ledger.map((r) => r.fiscalYearName))].sort().join(', ') || null,
    source: source ? [source.type, source.number, source.status].filter((v) => v !== null).join(' ') : 'none',
    balance_effect: accounts.map((r) => `${r.accountNumber} ${computeImpactDecimal(r.rootType, r.debit, r.credit).toFixed(2)}`).join(', ') || null,
    // Older drift of the party goes with it, which `impact` does not show.
    party_outstanding: outstandingText(at.outstanding, partiesAfter(at, c)),
    reconciled_until: [...cash.values()].map((day) => day ?? 'never').join(', ') || null,
    inventory_effect: stock.map((a) => `${a.number} ${a.before.toFixed(2)} -> ${a.after.toFixed(2)}`).join(', ') || null,
    document_ledger: documentLedger.map((g) => `${g.referenceType} ${g.fiscalYearName} ${g.rows} rows D ${g.debit.toFixed(2)} C ${g.credit.toFixed(2)}`).join(', ') || null,
    note: notes.join('; ') || null,
  };
}

const impactOn = ({ parties, registers }: Differences, { change }: Candidate): ImpactRow[] =>
  [...partyImpactOf(parties, change), ...registerImpactOf(registers, change)];

const factsOf = (rows: readonly LedgerRow[]): unknown[] =>
  rows.map((r) => [r.id, r.accountId, r.partyId, r.debit.toFixed(2), r.credit.toFixed(2), r.fiscalYearId, r.date]);

/** `hidden`: impact of the row in the approved plan when its cause there was impact-worse; the rows before it may have changed that since. */
function planRow(c: Candidate, impact: ImpactRow[], at: Differences, hidden?: readonly ImpactRow[]): RepairPlanRow {
  const { journal, period } = c;
  const { document: source, lines, ledger, target } = journal;
  const worse = worsens(impact);
  const verdict = classifyResync({
    cause: journal.cause === 'no-ledger' ? 'no-ledger' : 'amount-differs', otherYear: journal.otherYear,
    balanced: lines.length > 0 && sumOf(lines, 'debit').eq(sumOf(lines, 'credit')),
    paired: journal.paired, documentType: source?.type ?? null, documentActive: source?.active ?? null,
    documentTyped: journal.documentLedger.length > 0, partyUnclear: journal.partyUnclear, cash: c.cash.size > 0, reconciled: journal.reconciled, worse: worse || hidden !== undefined,
  });
  const cls = period.cls ?? verdict.cls;
  const origin = originOf(journal, period);
  const proposes = cls === 'closed-year' && WRITABLE.includes(verdict.cause) && !worse;
  const correction = proposes ? correctionOf(journal, origin, at.parties.roles) : undefined;
  const choices = period.cls ? undefined : verdict.choices;
  const isHidden = verdict.cause === 'impact-worse';
  // Not the amounts of the impact: a row written before this one moves them, and `cause` and `worse` tell when that matters.
  // Only a decision to widen a difference is one about its amounts, those the approved plan showed.
  const fingerprintIf = (widens: boolean): string => rowFingerprint(cls, RESYNC_ALE, {
    cause: verdict.cause, worse: widens, status: journal.status, date: journal.date, fiscalYearId: journal.fiscalYearId, sourceType: journal.sourceType,
    source: source && { type: source.type, id: source.id, active: source.active },
    lines: factsOf(lines), ledger: factsOf(ledger), parties: target.map((r) => r.partyId),
    ...(isHidden ? { widens: impactFacts(hidden ?? impact) } : {}),
  });
  return {
    key: keyOf(journal.id), cls, action: RESYNC_ALE, cause: verdict.cause, choices, fingerprint: fingerprintIf(worse || isHidden),
    // A decided row approved as widening a difference may widen it no longer, once the rows before it are written; never the other way.
    approvedAs: choices && !worse ? [fingerprintIf(true)] : undefined,
    fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, originFiscalYear: origin.fiscalYear, originClosed: origin.closed,
    amount: journal.difference, impact, approvedImpact: hidden, correction,
    detail: detailOf(c, { cls, cause: verdict.cause }, at, { worse, noProposal: correction?.length === 0 }),
  };
}

/** The differences as they stand once the row is written, or its correction posted. */
function afterRow(at: Differences, impact: readonly ImpactRow[], c: Candidate): Differences {
  const moved = <B extends PartyBaseline | RegisterBaseline>(baseline: B): B =>
    ({ ...baseline, differences: new Map([...baseline.differences, ...impact.map((i) => [`${i.role}|${i.key}`, i.after] as const)]) });
  return {
    parties: moved(at.parties), registers: moved(at.registers), inventory: new Map([...at.inventory, ...inventoryAfter(at.inventory, c.accounts)]),
    outstanding: new Map([...at.outstanding, ...partiesAfter(at, c)]),
  };
}

/** The journals with all that is read about each, those of closed years last: a proposal counts after every row this script writes. */
async function loadCandidates(tx: Tx, scope: AleMismatchScope): Promise<Candidate[]> {
  const journals = await loadMismatchedJournals(tx, scope);
  if (journals.length === 0) return [];
  const cashIds = [...await loadMoneyAccountIds(tx)];
  const reconciled = await lastReconciliations(tx, cashIds);
  const found: Candidate[] = [];
  for (const journal of journals) {
    const change = changeOf(journal);
    const touched = new Set(change.map((r) => r.accountId));
    found.push({
      journal, accounts: netRows(change, (r) => r.accountId), period: await periodStatusNoLock(tx, periodRefs(journal, journal.ledger)),
      change: {
        lines: change.map((r) => ({ accountId: r.accountId, partyId: r.partyId, debit: r.debit.toFixed(2), credit: r.credit.toFixed(2) })),
        partyAdjust: adjustsParties(journal),
      },
      cash: new Map(cashIds.filter((id) => touched.has(id)).map((id) => [id, reconciled.get(id) ?? null])),
    });
  }
  const closed = (c: Candidate): boolean => c.period.cls === 'closed-year';
  return [...found.filter((c) => !closed(c)), ...found.filter(closed)];
}

interface JudgeOptions {
  now: Date;
  /** Whether the row will be written: then it counts for those after it. */
  written: (row: RepairPlanRow) => boolean;
  /** Row key -> the approved impact of a row of cause impact-worse. */
  hidden?: ReadonlyMap<string, readonly ImpactRow[]>;
  /** Reads the value book and the stored outstanding for the CSV. */
  forCsv?: boolean;
}

/** Judges the journals of `scope` in key order, each on the differences the rows before it leave. */
async function judge(tx: Tx, scope: AleMismatchScope, { now, written, hidden, forCsv }: JudgeOptions): Promise<RepairPlanRow[]> {
  const candidates = await loadCandidates(tx, scope);
  if (candidates.length === 0) return [];
  const changes = candidates.map((c) => c.change);
  let at: Differences = {
    parties: await loadPartyBaseline(tx, changes), registers: await loadRegisterBaseline(tx, changes, { now }),
    inventory: forCsv ? await inventoryDifferences(tx, candidates.flatMap((c) => c.accounts.map((r) => r.accountId))) : new Map(),
    outstanding: forCsv ? await loadOutstandingPreview(tx, candidates.filter((c) => adjustsParties(c.journal)).flatMap((c) => partyIdsOf(changeOf(c.journal)))) : new Map(),
  };
  const rows: RepairPlanRow[] = [];
  for (const candidate of candidates) {
    const impact = impactOn(at, candidate);
    const row = planRow(candidate, impact, at, hidden?.get(keyOf(candidate.journal.id)));
    rows.push(row);
    if (written(row) || row.correction?.length) at = afterRow(at, impact, candidate);
  }
  return rows;
}

/** Every Submitted journal whose active ledger rows are missing or differ from its lines, classified. Reads only, without locks. `approved`: PlanInput.approved. */
export function planAleResync(
  tx: Tx, now: Date, scope: AleMismatchScope = {}, approved: ReadonlyMap<string, ApprovedImpact> = new Map(),
): Promise<RepairPlanRow[]> {
  return judge(tx, scope, { now, hidden: approvedImpactsOf(approved, 'impact-worse'), written: (row) => row.cls === 'repair', forCsv: true });
}

const isWorse = (row: RepairPlanRow): boolean => worsens(row.impact ?? []);

/**
 * The differences the rows to write leave under the decisions, which the plan does not know: a repair row
 * may be skipped and a cash row written. Refuses a row the plan did not show as widening a difference
 * and that does so now, because the apply would leave it alone.
 */
export async function impactAleResync(tx: Tx, items: readonly ApprovedRow[], now: Date): Promise<Map<string, readonly ImpactRow[]>> {
  const shown = new Set(items.filter((i) => isWorse(i.row)).map((i) => i.row.key));
  const rows = await judge(tx, { journalIds: idsOf(items) }, { now, written: () => true });
  const turned = rows.filter((r) => isWorse(r) && !shown.has(r.key)).map((r) => r.key);
  if (turned.length > 0) {
    throw new Error(`Refused: with these decisions the resync would widen the difference of a party or register, decide skip for: ${turned.join(', ')}`);
  }
  return new Map(rows.map((r) => [r.key, r.impact ?? []]));
}

/** What the resync changes per account, party and year, for the effective CSV. */
export async function previewAleResync(tx: Tx, { row }: ApprovedRow): Promise<EffectiveLine[]> {
  const [journal] = await loadResyncJournals(tx, [journalIdOf(row.key)]);
  return netRows(changeOf(journal), (r) => `${r.accountId} ${r.partyId ?? ''} ${r.fiscalYearId}`).map((r) => ({
    accountNumber: r.accountNumber, accountName: r.accountName, rootType: r.rootType, debit: r.debit, credit: r.credit, party: r.partyName, fiscalYear: r.fiscalYearName,
  }));
}

/** Fiscal years first, as a year close takes them, then the journals, their ledger rows and the accounts (step 4 of stockLocks.ts). */
async function lockJournals(tx: Tx, journalIds: readonly string[]): Promise<void> {
  const ids = [...journalIds];
  const dated = await tx.$queryRaw<{ date: Date; fiscalYearId: string; accountId: string | null }[]>`
    SELECT j.date, j.fiscal_year_id AS "fiscalYearId", l.account_id AS "accountId"
      FROM journal_entries j LEFT JOIN journal_entry_accounts l ON l.journal_entry_id = j.id WHERE j.id = ANY(${ids}::text[])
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

type MovedRow = AccountImpactLine & { partyId?: string | null; debit: Prisma.Decimal; credit: Prisma.Decimal };

/** Sets the flag of exactly these ledger rows and returns them. */
async function setCancelled(tx: Tx, ids: readonly string[], cancelled: boolean): Promise<MovedRow[]> {
  const rows = await tx.$queryRaw<MovedRow[]>`
    UPDATE accounting_ledger_entries SET is_cancelled = ${cancelled}
     WHERE id = ANY(${[...ids]}::text[]) AND is_cancelled = ${!cancelled}
    RETURNING account_id AS "accountId", party_id AS "partyId", debit, credit`;
  if (rows.length !== ids.length) throw new Error(`Ledger rows to resync changed under the lock: ${rows.length} of ${ids.length} left`);
  return rows;
}

/** Moves the stored balances from the rows taken off to those put on. */
const moveBalances = (tx: Tx, off: readonly MovedRow[], on: readonly MovedRow[]): Promise<void> => applyAccountImpacts(tx, [...takenOff(off), ...on]);

/** The journal, its lines and all its ledger rows, as the audit row keeps them; an undo finds them unchanged or refuses. */
async function stateOf(tx: Tx, journalId: string): Promise<Record<string, unknown> | null> {
  const journal = await tx.journalEntry.findUnique({
    where: { id: journalId },
    select: { status: true, date: true, fiscalYearId: true, sourceType: true, items: { orderBy: { id: 'asc' }, select: { accountId: true, partyId: true, debit: true, credit: true } } },
  });
  if (!journal) return null;
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journalId }, orderBy: { id: 'asc' },
    select: { id: true, date: true, fiscalYearId: true, accountId: true, partyId: true, debit: true, credit: true, isCancelled: true },
  });
  // Taking a row off that a bank reconciliation matched since would lose the match.
  const matched = await tx.bankReconciliationItem.count({ where: { isMatched: true, ledgerEntryId: { in: ledger.map((r) => r.id) } } });
  return { ...journal, ledger, matched };
}

async function applyResync(tx: Tx, { row }: ApprovedRow, ctx: RepairRunContext): Promise<{ journalIds: string[] }> {
  const id = journalIdOf(row.key);
  const [journal] = await loadResyncJournals(tx, [id]);
  await assertRepairPeriodsOpen(tx, periodRefs(journal, journal.ledger));
  const before = await stateOf(tx, id);
  const old = journal.ledger.map((r) => r.id);
  const off = await setCancelled(tx, old, true);
  // The parties are settled in `target`, so none is dropped here.
  const written = ledgerRowsForJournal({ ...journal, items: journal.target }, { ledgerPartyless: false }).map((r) => ({ ...r, id: randomUUID() }));
  await tx.accountingLedgerEntry.createMany({ data: written });
  await moveBalances(tx, off, journal.target);
  const parties = adjustsParties(journal) ? partyIdsOf([...off, ...journal.target]) : [];
  const outstanding = parties.length > 0 ? await recalcOutstanding(tx, parties) : null;
  await recordRepairItem(tx, ctx, {
    action: RESYNC_ALE, entityType: 'JournalEntry', entityId: id,
    before: { ...before, outstanding: outstanding?.before }, after: { ...await stateOf(tx, id), outstanding: outstanding?.after },
    undo: { kind: 'cancel-ale', ids: written.map((r) => r.id), reactivate: old },
  });
  return { journalIds: [id] };
}

/** `clock` is only for tests; the register differences are read as of its day. */
export function aleResyncStep(clock: () => Date = () => new Date()): RepairStep {
  return {
    ledger: true,
    journalIds: (item) => idsOf([item]),
    lock: (tx, items) => lockJournals(tx, idsOf(items)),
    current: async (tx, items) => {
      const planned = new Map(items.map((i) => [i.row.key, i.row.fingerprint]));
      const found = ({ key, fingerprint, approvedAs = [] }: RepairPlanRow): string => approvedAs.find((f) => f === planned.get(key)) ?? fingerprint;
      const hidden = approvedImpactsOf(new Map(items.map(({ row }) => [row.key, approvedStateOf(row)])), 'impact-worse');
      const rows = await judge(tx, { journalIds: idsOf(items) }, { now: clock(), hidden, written: (row) => found(row) === planned.get(row.key) });
      return new Map(rows.map((r) => [r.key, found(r)]));
    },
    apply: applyResync,
  };
}

/** The ledger rows an audit row of this script wrote (`ids`) or took off (`reactivate`). */
function recordedIds(item: RepairItemRecord, name: 'ids' | 'reactivate'): string[] {
  const ids = item.undo?.[name];
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) throw new Error(`The audit row of ${item.entityId} names no ledger rows to take back`);
  return ids;
}

/** The stored outstanding an audit row of this script kept; undefined for a journal that adjusts no party. */
const keptOutstanding = (state: unknown): StoredOutstanding | undefined => (state as { outstanding?: StoredOutstanding } | null)?.outstanding;

/** Undo kind `cancel-ale`: the written rows off and the old ones on, while the journal, its lines and all its ledger rows are as the resync left them. */
export const cancelAle: UndoHandler = {
  periods: async (tx, item) => {
    const journal = await tx.journalEntry.findUnique({ where: { id: item.entityId }, select: { date: true, fiscalYearId: true } });
    const ids = [...recordedIds(item, 'ids'), ...recordedIds(item, 'reactivate')];
    const rows = await tx.accountingLedgerEntry.findMany({ where: { id: { in: ids } }, select: { date: true, fiscalYearId: true } });
    return journal ? periodRefs(journal, rows) : rows;
  },
  lock: (tx, items) => lockJournals(tx, items.map((i) => i.entityId)),
  current: async (tx, item) => {
    const state = await stateOf(tx, item.entityId);
    // Any new document moves the outstanding, which refuses no undo: restoreOutstanding compares it.
    return state && { ...state, outstanding: keptOutstanding(item.after) };
  },
  undo: async (tx, item, ctx) => {
    const off = await setCancelled(tx, recordedIds(item, 'ids'), true);
    await moveBalances(tx, off, await setCancelled(tx, recordedIds(item, 'reactivate'), false));
    const [before, after] = [keptOutstanding(item.before), keptOutstanding(item.after)];
    if (before && after) await restoreOutstanding(tx, { before, after }, { ...ctx, rowKey: item.rowKey ?? undefined }, `${item.action}-undo`);
  },
};
