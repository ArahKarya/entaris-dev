// What 11.I2 reads about the difference between the inventory ledger and the value book of an account (plan
// step 11, PR-11.I2): its size on both sides of the valuation baseline, the documents that explain it, and
// what stops an alignment. Reads only, without locks.
//
// The journals of repair runs are dated the day they were posted, so a correction of old data shows in the
// gap of today but not in the gap at the baseline. Without repairEffects the part it already corrected would
// be corrected again, with the opposite amount left over after the baseline.

import type { FiscalYear } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import { findInventoryAccountGaps, findInventoryComponents, type InventoryAccountGap, type InventoryComponent, type InventoryComponentCause } from '../audit/legacyInventoryComponents';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { COGS_QUEUE_SCRIPT, type LegacyCogsScope } from '../inventory/legacyCogsQueue';
import { findStockDrift } from '../inventory/stockDriftRepair';
import { CANCELLED_PI_REVISIONS_SCRIPT, revisionJournalKey, type RevisionScope } from './cancelledPiRevisionFacts';
import { planCancelledPiRevisions } from './cancelledPiRevisions';
import { planCogsQueueLegacy } from './cogsQueueLegacy';
import { itemAccounts, loadNotes, unbilledLines, unpostedCost } from './deliveryOrderFacts';
import { DELIVERY_ORDER_SPLIT_SCRIPT, deliveryOrderKey, planDeliveryOrderSplit, type SplitScope } from './deliveryOrderSplit';
import { INVENTORY_ALIGN_SCRIPT } from './registry';
import { findUnfinishedRuns } from './repairApproval';
import { loadRun, loadRunItems } from './repairAudit';
import { loadRepairDecisions, type LoadedRepairDecision } from './repairDecisions';
import { needsApproval, type RepairPlanRow, type Tx } from './repairPlan';
import { REPAIR_REVALUATION_REFERENCE } from './repairRevaluation';

export const ALIGN_KIND = 'inv-align';

/** Side of the account's valuation baseline a difference arose on; 'after' when the book has no baseline. */
export type Side = 'before' | 'after';

/** Documents that explain a part of the gap, in the order they are written. */
export const EXPLAINED = [
  'partly-billed-note', 'skipped-cogs-journal', 'legacy-stt-cancel', // left to the script that owns them
  'accepted-note', 'cogs-journal', 'service-line', 'batch-cost-run', 'run-cancelled',
] as const;
export type ExplainedCause = (typeof EXPLAINED)[number];
/** Settlement journals: the value book may hold their amount too, so only the gap shows what is due. All others are in the gap in full. */
export const MAY_BE_IN_BOOK: readonly ExplainedCause[] = ['skipped-cogs-journal', 'cogs-journal'];

export interface AlignPart {
  accountId: string;
  cause: ExplainedCause;
  reference: string;
  /** When the ledger and the value book parted. */
  date: Date;
  /** Day of the document whose year the amount belongs to. */
  originDate: Date;
  /** Effect on ledger - value book. */
  amount: Decimal;
}

export interface AlignScope {
  /** Only these inventory accounts and the documents on them; the whole book without it. */
  accountIds?: readonly string[];
}

export interface AlignFacts {
  gaps: InventoryAccountGap[];
  parts: AlignPart[];
  /** Findings of the audit that add up to the gap, for the reader of the CSV. */
  findings: InventoryComponent[];
  effects: RepairEffects;
  yearOf: (date: Date) => FiscalYear | null;
  /** Why no row may be written yet; empty when the scripts before this one are done. */
  blockers: string[];
}

const ZERO = new Decimal(0);
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

export const sideOf = (date: Date, baselineDay: string | null): Side => (baselineDay !== null && businessDay(date) <= baselineDay ? 'before' : 'after');

// ---- effect of the repair runs ----

/** An active alignment journal of this script: what it moved the account by, under the id of its sourceKey. */
export interface AlignmentPosted {
  id: string;
  accountId: string;
  amount: Decimal;
  /** Its run has not ended: rows approved with it may still wait for their batch. */
  open: boolean;
}

export interface RepairEffects {
  posted: AlignmentPosted[];
  /** Account id -> what repair runs since the baseline moved the gap of before it by. */
  before: ReadonlyMap<string, Decimal>;
}

const alignIdSide = (id: string, accountId: string): Side => (/^-[a-z-]+-before(-|$)/.test(id.slice(accountId.length)) ? 'before' : 'after');

/** Journals corrected by a value row that has no journal of its own (11.S4 void-split), by movement id. */
async function correctedByMovement(tx: Tx, movementIds: readonly string[]): Promise<Map<string, string>> {
  const rows = await tx.auditLog.findMany({ where: { entityType: 'StockMovement', entityId: { in: [...movementIds] }, via: 'repair' }, select: { entityId: true, viaMeta: true } });
  const prefix = revisionJournalKey('');
  return new Map(rows.flatMap(({ entityId, viaMeta }) => {
    const key = (viaMeta as { rowKey?: string } | null)?.rowKey;
    return key?.startsWith(prefix) ? [[entityId, key.slice(prefix.length)] as const] : [];
  }));
}

/** Journals of runs of this script without an end: the one that is running, or one that stopped and may be resumed. */
async function openRunJournals(tx: Tx): Promise<ReadonlySet<string>> {
  const ids: string[] = [];
  for (const runId of await findUnfinishedRuns(tx, INVENTORY_ALIGN_SCRIPT)) {
    const run = await loadRun(tx, runId);
    if (run) ids.push(...(await loadRunItems(tx, run)).map((i) => i.entityId));
  }
  return new Set(ids);
}

/**
 * What the active REPAIR:* journals and the value rows of repair runs moved the gap by. A journal and its
 * own value row move the ledger and the book alike, so only the ones without the other count. A correction
 * counts before the baseline unless the journal it corrects is from after it.
 */
export async function repairEffects(tx: Tx, gaps: readonly InventoryAccountGap[]): Promise<RepairEffects> {
  const baselineOf = new Map(gaps.map((g) => [g.accountId, g.baselineDay]));
  const journals = await tx.journalEntry.findMany({
    where: { sourceKey: { startsWith: 'REPAIR:' }, status: 'Submitted', stockMovement: { is: null } }, select: { id: true, date: true, sourceKey: true },
  });
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: { in: journals.map((j) => j.id) }, isCancelled: false, accountId: { in: [...baselineOf.keys()] } },
    select: { referenceId: true, accountId: true, debit: true, credit: true },
  });
  const moves = await tx.stockMovement.findMany({
    where: { referenceType: REPAIR_REVALUATION_REFERENCE, journalEntryId: null, isCancelled: false }, select: { id: true, date: true, valueDelta: true, item: { select: { accountId: true } } },
  });
  const role = await inventoryAccountFor(tx, { accountId: null });
  const byMovement = await correctedByMovement(tx, moves.map((m) => m.id));
  const openRuns = await openRunJournals(tx);
  const segments = new Map(journals.map((j) => [j.id, { date: j.date, parts: j.sourceKey!.split(':') }]));
  const correctedIds = [...byMovement.values(), ...[...segments.values()].map(({ parts }) => parts[3])];
  const corrected = new Map((await tx.journalEntry.findMany({ where: { id: { in: correctedIds } }, select: { id: true, date: true } })).map((j) => [j.id, j.date]));

  const journalLines = ledger.map((l) => {
    const { date, parts: [, script, kind, id] } = segments.get(l.referenceId)!;
    const own = script === INVENTORY_ALIGN_SCRIPT && kind === ALIGN_KIND;
    return { id, own, open: openRuns.has(l.referenceId), accountId: l.accountId, date, amount: dec(l.debit).minus(l.credit.toString()), side: own ? alignIdSide(id, l.accountId) : null, origin: corrected.get(id) };
  });
  const values = moves.map((m) => ({ accountId: m.item.accountId ?? role, date: m.date, amount: dec(m.valueDelta).negated(), side: null, origin: corrected.get(byMovement.get(m.id) ?? '') }));
  const before = [...journalLines, ...values].reduce((all, { accountId, date, amount, side, origin }) => {
    const baselineDay = baselineOf.get(accountId ?? '');
    // Dated up to the baseline, it is part of the gap there already.
    if (!accountId || !baselineDay || sideOf(date, baselineDay) === 'before') return all;
    return (side ?? (origin ? sideOf(origin, baselineDay) : 'before')) === 'after' ? all : new Map([...all, [accountId, (all.get(accountId) ?? ZERO).plus(amount)]]);
  }, new Map<string, Decimal>());
  return { posted: journalLines.filter((l) => l.own).map(({ id, accountId, amount, open }) => ({ id, accountId, amount, open })), before };
}

// ---- the documents ----

type Decisions = ReadonlyMap<string, LoadedRepairDecision>;

/** Unposted cost of the partly billed notes, from when their invoice left the lines out. Only an accepted note is posted here. */
async function noteParts(tx: Tx, rows: readonly RepairPlanRow[], decisions: Decisions): Promise<AlignPart[]> {
  const keys = new Set(rows.filter((r) => r.cause !== 'from-invoice').map((r) => r.key));
  const notes = await loadNotes(tx, [...keys].map((k) => k.slice(deliveryOrderKey('').length)));
  const accountOf = await itemAccounts(tx, notes);
  return notes.flatMap((note) => unbilledLines(note).flatMap((line): AlignPart[] => {
    const account = accountOf(line);
    const billed = note.invoice && note.invoice.date > note.date ? note.invoice.date : note.date;
    return account ? [{
      accountId: account.id, cause: decisions.get(deliveryOrderKey(note.id))?.decision === 'accept' ? 'accepted-note' : 'partly-billed-note',
      reference: note.doNumber, date: billed, originDate: note.date, amount: dec(unpostedCost(note, line)),
    }] : [];
  }));
}

/** Settlement journals of cancelled invoices that credited the ledger without a value row. */
function cogsJournalParts(rows: readonly RepairPlanRow[], decisions: Decisions, idByNumber: ReadonlyMap<string, string>): AlignPart[] {
  return rows.flatMap((r): AlignPart[] => {
    const decision = decisions.get(r.key)?.decision;
    const accountId = idByNumber.get(String(r.detail.inventory_account));
    if (r.detail.value_row !== 'no' || !r.amount || !accountId || (decision !== 'accept' && decision !== 'skip')) return [];
    const date = new Date(String(r.detail.date));
    return [{ accountId, cause: decision === 'accept' ? 'cogs-journal' : 'skipped-cogs-journal', reference: String(r.detail.document), date, originDate: date, amount: dec(r.amount).negated() }];
  });
}

const AUDITED: Partial<Record<InventoryComponentCause, ExplainedCause>> = {
  'class-b-legacy-stt-cancel': 'legacy-stt-cancel', 'cause-pi-service-line': 'service-line',
  'cause-batch-cost-run': 'batch-cost-run', 'cause-run-cancelled-or-edited': 'run-cancelled',
};

/** What the baseline took in parted on the baseline day; the year it belongs to stays that of its own date. */
function auditedParts(findings: readonly InventoryComponent[], gaps: readonly InventoryAccountGap[]): AlignPart[] {
  const baselineOf = new Map(gaps.map((g) => [g.accountId, g.baselineDay]));
  return findings.flatMap(({ accountId, cause, reference, date, amount, inBaseline }) => {
    const own = AUDITED[cause];
    if (!own || !accountId || !date || !amount) return [];
    const baselineDay = inBaseline ? baselineOf.get(accountId) : null;
    return [{ accountId, cause: own, reference, date: baselineDay ? new Date(baselineDay) : date, originDate: date, amount }];
  });
}

// ---- what stops an alignment ----

const NAMED = 5;
const named = (names: readonly string[]): string => names.slice(0, NAMED).join(', ') + (names.length > NAMED ? `, ... (${names.length})` : '');

/** Rows a script would still write or ask about, without a decision on record. */
const undecided = (rows: readonly RepairPlanRow[], decisions: Decisions): string[] =>
  rows.filter((r) => needsApproval(r) && !decisions.has(r.key)).map((r) => String(r.detail.document ?? r.key));

async function driftBlockers(tx: Tx, gaps: readonly InventoryAccountGap[], itemIds: string[] | undefined): Promise<string[]> {
  const phantom = gaps.filter((g) => !(g.today.phantomQtyValue ?? ZERO).isZero()).map((g) => `${g.accountNumber} ${g.today.phantomQtyValue!.toFixed(2)}`);
  const drift = (await findStockDrift(tx, { itemIds })).map((d) => d.code);
  return phantom.length + drift.length === 0 ? [] : [`stock no warehouse holds, run e3-stock-drift first: ${named([...phantom, ...drift])}`];
}

// ---- scope ----

interface DocumentScope { cogs: LegacyCogsScope; notes: SplitScope; revisions: RevisionScope; itemIds?: string[] }

/** Items posting to the accounts. */
export async function itemsOn(tx: Tx, accountIds: readonly string[]): Promise<string[]> {
  const role = await inventoryAccountFor(tx, { accountId: null });
  const items = await tx.inventoryItem.findMany({
    where: { OR: [{ accountId: { in: [...accountIds] } }, ...(role && accountIds.includes(role) ? [{ accountId: null }] : [])] }, select: { id: true },
  });
  return items.map((i) => i.id);
}

async function documentScope(tx: Tx, accountIds: readonly string[] | undefined): Promise<DocumentScope> {
  if (!accountIds) return { cogs: {}, notes: {}, revisions: {} };
  const itemIds = await itemsOn(tx, accountIds);
  const notes = await tx.deliveryOrder.findMany({ where: { items: { some: { inventoryItemId: { in: itemIds } } } }, select: { id: true } });
  const lines = await tx.journalItem.findMany({ where: { accountId: { in: [...accountIds] } }, select: { journalEntryId: true }, distinct: ['journalEntryId'] });
  return { itemIds, cogs: { itemIds }, notes: { deliveryOrderIds: notes.map((n) => n.id) }, revisions: { journalIds: lines.map((l) => l.journalEntryId) } };
}

/** Throws while a run of 11.I1, 11.S3 or 11.S4 has no end (loadRepairDecisions). */
export async function loadAlignFacts(tx: Tx, now: Date, { accountIds }: AlignScope = {}): Promise<AlignFacts> {
  const scope = await documentScope(tx, accountIds);
  const inScope = (id: string | null): boolean => id !== null && (!accountIds || accountIds.includes(id));
  const gaps = (await findInventoryAccountGaps(tx)).filter((g) => inScope(g.accountId));
  const findings = (await findInventoryComponents(tx)).filter((c) => inScope(c.accountId));

  const cogs = { rows: await planCogsQueueLegacy(tx, scope.cogs), decisions: await loadRepairDecisions(tx, COGS_QUEUE_SCRIPT) };
  const notes = { rows: await planDeliveryOrderSplit(tx, now, scope.notes), decisions: await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT) };
  const revisions = { rows: await planCancelledPiRevisions(tx, null, scope.revisions), decisions: await loadRepairDecisions(tx, CANCELLED_PI_REVISIONS_SCRIPT) };
  const waiting = [
    { script: COGS_QUEUE_SCRIPT, what: 'old COGS queue rows or settlement journals', names: undecided(cogs.rows, cogs.decisions) },
    { script: DELIVERY_ORDER_SPLIT_SCRIPT, what: 'partly billed Surat Jalan', names: undecided(notes.rows, notes.decisions) },
    // One of a closed year is corrected with its value row, which leaves the gap as it is.
    { script: CANCELLED_PI_REVISIONS_SCRIPT, what: 'price revisions of cancelled invoices', names: undecided(revisions.rows.filter((r) => !r.yearClosed), revisions.decisions) },
  ].filter((w) => w.names.length > 0);

  const accounts = await inventoryAccountSet(tx);
  const years = (await tx.fiscalYear.findMany({ orderBy: { startDate: 'desc' } })).map((year) => ({ year, ...fiscalYearRange(year) }));
  return {
    gaps, findings, effects: await repairEffects(tx, gaps),
    parts: [
      ...(await noteParts(tx, notes.rows, notes.decisions)), ...cogsJournalParts(cogs.rows, cogs.decisions, new Map(accounts.map((a) => [a.accountNumber, a.id]))), ...auditedParts(findings, gaps),
    ].filter((p) => inScope(p.accountId) && !p.amount.isZero()),
    yearOf: (date) => {
      const day = businessDay(date);
      return years.find((y) => y.startDay <= day && day <= y.endDay)?.year ?? null;
    },
    blockers: [...(await driftBlockers(tx, gaps, scope.itemIds)), ...waiting.map((w) => `${w.what} without a decision, run ${w.script} first: ${named(w.names)}`)],
  };
}
