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
import {
  findInventoryAccountGaps, findInventoryComponents, findRevisionsInBaseline, type InventoryAccountGap, type InventoryComponent, type InventoryComponentCause, type RevisionInBaseline,
} from '../audit/legacyInventoryComponents';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { COGS_QUEUE_SCRIPT, type LegacyCogsScope } from '../inventory/legacyCogsQueue';
import { findStockDrift } from '../inventory/stockDriftRepair';
import { groupHoldsRole } from '../ledger/accountGuard';
import { CANCELLED_PI_REVISIONS_SCRIPT, revisionJournalId, revisionJournalKey, type RevisionScope } from './cancelledPiRevisionFacts';
import { planCancelledPiRevisions } from './cancelledPiRevisions';
import { planCogsQueueLegacy } from './cogsQueueLegacy';
import { itemAccounts, loadNotes, unbilledLines, unpostedCost } from './deliveryOrderFacts';
import { DELIVERY_ORDER_SPLIT_SCRIPT, deliveryOrderKey, planDeliveryOrderSplit, type SplitScope } from './deliveryOrderSplit';
import { INVENTORY_ALIGN_SCRIPT } from './registry';
import { loadRun, loadRunItems } from './repairAudit';
import { loadRepairDecisions, type LoadedRepairDecision } from './repairDecisions';
import { MIXED_GROUP_ROLES } from './repairJournal';
import { needsApproval, type RepairPlanRow, type Tx } from './repairPlan';
import { REPAIR_REVALUATION_REFERENCE } from './repairRevaluation';

export const ALIGN_KIND = 'inv-align';

/** Side of the account's valuation baseline a difference arose on; 'after' when the book has no baseline. */
export type Side = 'before' | 'after';

/** Documents that explain a part of the gap, in the order they are written. */
export const EXPLAINED = [
  'partly-billed-note', 'skipped-cogs-journal', 'skipped-revision', 'legacy-stt-cancel', // left to the script that owns them
  'accepted-note', 'cogs-journal', 'service-line', 'batch-cost-run', 'run-cancelled',
] as const;
export type ExplainedCause = (typeof EXPLAINED)[number];
/** Settlement journals and price revisions: the value book may hold their amount too, so only the gap shows what is due. All others are in the gap in full. */
export const MAY_BE_IN_BOOK: readonly ExplainedCause[] = ['skipped-cogs-journal', 'skipped-revision', 'cogs-journal'];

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
  /** Account id -> ledger amount dated after the baseline of price revisions whose value the baseline holds. */
  revised: ReadonlyMap<string, Decimal>;
  /** Accounts that are compared only because they share a group with stock, and with cash: they may hold anything. */
  mixedGroup: ReadonlySet<string>;
  yearOf: (date: Date) => FiscalYear | null;
  /** Why no row may be written yet; empty when the scripts before this one are done. */
  blockers: string[];
}

const ZERO = new Decimal(0);
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const addTo = (all: ReadonlyMap<string, Decimal>, key: string, amount: Decimal): Map<string, Decimal> => new Map([...all, [key, (all.get(key) ?? ZERO).plus(amount)]]);

export const sideOf = (date: Date, baselineDay: string | null): Side => (baselineDay !== null && businessDay(date) <= baselineDay ? 'before' : 'after');

// ---- effect of the repair runs ----

/** The documents of one cause and origin year on one side of the baseline. */
export interface ComponentRef {
  /** '<accountId>-<cause>-<side>-<fiscalYearId>': RepairPlanRow.key, and the id of its journals. */
  key: string;
  cause: ExplainedCause;
  side: Side;
  year: FiscalYear | null;
}

/** An active alignment journal of this script: what it moved the account by. */
export interface AlignmentPosted {
  journalId: string;
  /** Journal number and counter accounts. */
  label: string;
  accountId: string;
  amount: Decimal;
  /** What it was posted for; null for what no document explained. */
  component: ComponentRef | null;
}

export interface RepairEffects {
  posted: AlignmentPosted[];
  /** Account id -> what repair runs since the baseline moved the gap of before it by. */
  before: ReadonlyMap<string, Decimal>;
}

export const componentRef = (accountId: string, cause: ExplainedCause, side: Side, year: FiscalYear | null): ComponentRef =>
  ({ key: `${accountId}-${cause}-${side}-${year?.id ?? 'none'}`, cause, side, year });

/** The component a journal id names; a second journal of it has a number at the end. */
export function componentOfId(id: string, accountId: string, years: readonly FiscalYear[]): ComponentRef | null {
  const refs = EXPLAINED.flatMap((cause) => (['before', 'after'] as const).flatMap((side) => [...years, null].map((year) => componentRef(accountId, cause, side, year))));
  return refs.find(({ key }) => id.startsWith(key) && /^(-\d+)?$/.test(id.slice(key.length))) ?? null;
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

/** Accounts the run has written, each in one batch, so it is done with them. */
async function accountsWrittenBy(tx: Tx, runId: string | null | undefined, posted: readonly AlignmentPosted[]): Promise<ReadonlySet<string>> {
  const run = runId ? await loadRun(tx, runId) : null;
  const ids = new Set(run ? (await loadRunItems(tx, run)).map((i) => i.entityId) : []);
  return new Set(posted.filter((p) => ids.has(p.journalId)).map((p) => p.accountId));
}

/**
 * What the active REPAIR:* journals and the value rows of repair runs moved the gap by. A journal and its
 * own value row move the ledger and the book alike, so only the ones without the other count. A correction
 * counts before the baseline unless the journal it corrects is from after it, and not one of `revisions`.
 */
export async function repairEffects(tx: Tx, gaps: readonly InventoryAccountGap[], revisions: readonly RevisionInBaseline[], years: readonly FiscalYear[]): Promise<RepairEffects> {
  const baselineOf = new Map(gaps.map((g) => [g.accountId, g.baselineDay]));
  const journals = await tx.journalEntry.findMany({
    where: { sourceKey: { startsWith: 'REPAIR:' }, status: 'Submitted', stockMovement: { is: null } },
    select: { id: true, date: true, sourceKey: true, entryNumber: true, items: { select: { accountId: true, account: { select: { accountNumber: true } } } } },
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
  const segments = new Map(journals.map((j) => [j.id, { ...j, parts: j.sourceKey!.split(':') }]));
  const correctedIds = [...byMovement.values(), ...[...segments.values()].map(({ parts }) => parts[3])];
  const corrected = new Map((await tx.journalEntry.findMany({ where: { id: { in: correctedIds } }, select: { id: true, date: true } })).map((j) => [j.id, j.date]));

  const sideOfCorrected = (journalId: string, accountId: string, baselineDay: string): Side => {
    const date = corrected.get(journalId);
    return !date || revisions.some((r) => r.journalId === journalId && r.accountId === accountId) ? 'before' : sideOf(date, baselineDay);
  };

  const journalLines = ledger.map((l) => {
    const { date, entryNumber, items, parts: [, script, kind, id] } = segments.get(l.referenceId)!;
    const own = script === INVENTORY_ALIGN_SCRIPT && kind === ALIGN_KIND;
    const against = [...new Set(items.filter((i) => i.accountId !== l.accountId).map((i) => i.account.accountNumber))].join(' ');
    return { journalId: l.referenceId, label: `${entryNumber} against ${against}`, id, own, accountId: l.accountId, date, amount: dec(l.debit).minus(l.credit.toString()), side: own ? alignIdSide(id, l.accountId) : null, corrects: id };
  });
  const values = moves.map((m) => ({ accountId: m.item.accountId ?? role, date: m.date, amount: dec(m.valueDelta).negated(), side: null, corrects: byMovement.get(m.id) ?? '' }));
  const before = [...journalLines, ...values].reduce((all, { accountId, date, amount, side, corrects }) => {
    const baselineDay = baselineOf.get(accountId ?? '');
    // Dated up to the baseline, it is part of the gap there already.
    if (!accountId || !baselineDay || sideOf(date, baselineDay) === 'before') return all;
    return (side ?? sideOfCorrected(corrects, accountId, baselineDay)) === 'after' ? all : addTo(all, accountId, amount);
  }, new Map<string, Decimal>());
  return { posted: journalLines.filter((l) => l.own).map(({ journalId, label, id, accountId, amount }) => ({ journalId, label, accountId, amount, component: componentOfId(id, accountId, years) })), before };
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

/** Revisions whose journal another journal or a value row of its own already answers. */
const REVISION_SETTLED: readonly (string | undefined)[] = ['already-reversed', 'value-ledger-revision'];

/**
 * What the skipped price revisions of cancelled invoices still hold on the ledger. 11.S4 can void them later,
 * which takes that amount off inventory, so it must not be swept here before. Not those of a closed year: their
 * correction leaves the ledger and the value book as far apart as they are.
 */
async function revisionParts(
  tx: Tx, rows: readonly RepairPlanRow[], decisions: Decisions, gaps: readonly InventoryAccountGap[], revisedJournals: readonly RevisionInBaseline[],
): Promise<AlignPart[]> {
  const skipped = rows.filter((r) => !r.yearClosed && !REVISION_SETTLED.includes(r.cause) && decisions.get(r.key)?.decision === 'skip');
  const journals = new Map(skipped.map((r) => [revisionJournalId(r.key), { reference: String(r.detail.document), date: new Date(String(r.detail.date)) }]));
  const baselineOf = new Map(gaps.map((g) => [g.accountId, g.baselineDay]));
  const ledger = await tx.accountingLedgerEntry.groupBy({
    by: ['referenceId', 'accountId'], _sum: { debit: true, credit: true },
    where: { referenceType: 'JournalEntry', referenceId: { in: [...journals.keys()] }, isCancelled: false, accountId: { in: [...baselineOf.keys()] } },
  });
  return ledger.map(({ referenceId, accountId, _sum }) => {
    const { reference, date } = journals.get(referenceId)!;
    const baselineDay = revisedJournals.some((r) => r.journalId === referenceId && r.accountId === accountId) ? baselineOf.get(accountId) : null;
    return { accountId, cause: 'skipped-revision', reference, date: baselineDay ? new Date(baselineDay) : date, originDate: date, amount: dec(_sum.debit ?? 0).minus((_sum.credit ?? 0).toString()) };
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

// ---- accounts that may hold no stock ----

/** Accounts of the set that are neither a role's nor an item's, in a group with cash or employee advances. */
async function accountsInMixedGroups(tx: Tx, accounts: Awaited<ReturnType<typeof inventoryAccountSet>>): Promise<ReadonlySet<string>> {
  const siblings = await tx.account.findMany({ where: { id: { in: accounts.filter((a) => a.kinds.every((k) => k === 'sibling')).map((a) => a.id) } }, select: { id: true, parentId: true } });
  const mixed = new Set<string>();
  for (const groupId of new Set(siblings.flatMap((a) => a.parentId ?? []))) if (await groupHoldsRole(tx, groupId, MIXED_GROUP_ROLES)) mixed.add(groupId);
  return new Set(siblings.filter((a) => a.parentId !== null && mixed.has(a.parentId)).map((a) => a.id));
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

/** Throws while a run of 11.I1, 11.S3 or 11.S4 has no end (loadRepairDecisions). `runId`: the run that is asking. */
export async function loadAlignFacts(tx: Tx, now: Date, { accountIds }: AlignScope = {}, runId?: string | null): Promise<AlignFacts> {
  const scope = await documentScope(tx, accountIds);
  const inScope = (id: string | null): boolean => id !== null && (!accountIds || accountIds.includes(id));
  const gaps = (await findInventoryAccountGaps(tx)).filter((g) => inScope(g.accountId));
  const findings = (await findInventoryComponents(tx)).filter((c) => inScope(c.accountId));

  const cogs = { rows: await planCogsQueueLegacy(tx, scope.cogs), decisions: await loadRepairDecisions(tx, COGS_QUEUE_SCRIPT) };
  const notes = { rows: await planDeliveryOrderSplit(tx, now, scope.notes), decisions: await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT) };
  const revisions = { rows: await planCancelledPiRevisions(tx, null, scope.revisions), decisions: await loadRepairDecisions(tx, CANCELLED_PI_REVISIONS_SCRIPT) };
  const accounts = await inventoryAccountSet(tx);
  const idByNumber = new Map(accounts.map((a) => [a.accountNumber, a.id]));
  const years = await tx.fiscalYear.findMany({ orderBy: { startDate: 'desc' } });
  const revisedJournals = await findRevisionsInBaseline(tx, gaps);
  const effects = await repairEffects(tx, gaps, revisedJournals, years);
  // 11.I1 judges a journal without a value row by the gap of its account, which this run has changed there.
  const written = await accountsWrittenBy(tx, runId, effects.posted);
  const settlements = cogs.rows.filter((r) => r.detail.value_row !== 'no' || !written.has(idByNumber.get(String(r.detail.inventory_account)) ?? ''));
  const waiting = [
    { script: COGS_QUEUE_SCRIPT, what: 'old COGS queue rows or settlement journals', names: undecided(settlements, cogs.decisions) },
    { script: DELIVERY_ORDER_SPLIT_SCRIPT, what: 'partly billed Surat Jalan', names: undecided(notes.rows, notes.decisions) },
    // One of a closed year is corrected with its value row, which leaves the gap as it is.
    { script: CANCELLED_PI_REVISIONS_SCRIPT, what: 'price revisions of cancelled invoices', names: undecided(revisions.rows.filter((r) => !r.yearClosed), revisions.decisions) },
  ].filter((w) => w.names.length > 0);

  const ranges = years.map((year) => ({ year, ...fiscalYearRange(year) }));
  return {
    gaps, findings, effects, mixedGroup: await accountsInMixedGroups(tx, accounts),
    revised: revisedJournals.reduce((all, r) => addTo(all, r.accountId, r.amount), new Map<string, Decimal>()),
    parts: [
      ...(await noteParts(tx, notes.rows, notes.decisions)), ...cogsJournalParts(cogs.rows, cogs.decisions, idByNumber),
      ...(await revisionParts(tx, revisions.rows, revisions.decisions, gaps, revisedJournals)), ...auditedParts(findings, gaps),
    ].filter((p) => inScope(p.accountId) && !p.amount.isZero()),
    yearOf: (date) => {
      const day = businessDay(date);
      return ranges.find((y) => y.startDay <= day && day <= y.endDay)?.year ?? null;
    },
    blockers: [...(await driftBlockers(tx, gaps, scope.itemIds)), ...waiting.map((w) => `${w.what} without a decision, run ${w.script} first: ${named(w.names)}`)],
  };
}
