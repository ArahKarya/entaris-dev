// Writes and undoes the rows of cogsQueueLegacy.ts (plan step 11 PR-11.I1). The value book and the ledger
// move only through the settlement's own functions (cogsBackfillService.ts, cogsBackfillReverse.ts),
// repairRevaluation and postRepairJournal.
//
// Locks (inventory/stockLocks.ts): the invoices (1), so no cancel changes the queue meanwhile; every item
// of the batch, and for a ledger-only correction every item of its account, whose value the gap is
// measured with (2); numbers (3) and accounts (4) inside the postings.
import { Prisma } from '@prisma/client';
import { cancelTrail } from '../../utils/cancelClaim';
import { fiscalYearOn } from '../../utils/periodGuard';
import { reverseCogsSettlementsByTrigger, voidCogsSettlementJournals } from '../cogsBackfillReverse';
import { settleCogsBackfillForItem } from '../cogsBackfillService';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { reverseMovement } from '../inventory/inventoryLedger';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import {
  COGS_CLOSED_KIND, COGS_QUEUE_SCRIPT, findCancelledSettleJournals, findLegacyCogsQueues, type LegacyCogsScope, type LegacyQueueRow, type LegacySettleJournal,
} from '../inventory/legacyCogsQueue';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { lockInventoryRows } from '../inventory/stockLocks';
import { sourceKeys } from '../ledger/journalSource';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { missingMappingError } from '../systemAccounts';
import {
  byItem, closedYearLines, inventorySideOf, periodRefsOf, planCogsQueueLegacy, queueFacts, settlementOf, splitAtBaseline,
} from './cogsQueueLegacy';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { assertRepairPeriodsOpen, type Tx } from './repairPlan';
import { planRepairRevaluation, repairRevaluation } from './repairRevaluation';
import type { UndoContext, UndoHandlers } from './repairUndo';

const idOf = (key: string): string => key.slice(key.indexOf('-') + 1);
const idsOf = (items: readonly ApprovedRow[], prefix: string): string[] =>
  items.filter((i) => i.row.key.startsWith(prefix)).map((i) => idOf(i.row.key));
const trailOf = (ctx: Pick<UndoContext, 'operatorId' | 'approvalRef'>, what: string) =>
  cancelTrail(ctx.operatorId, `${what} (${COGS_QUEUE_SCRIPT}, ${ctx.approvalRef})`);

async function journalOf(tx: Tx, key: string): Promise<LegacySettleJournal> {
  const [found] = await findCancelledSettleJournals(tx, { journalIds: [idOf(key)] });
  return found;
}

async function inventorySide(tx: Tx, je: LegacySettleJournal) {
  return inventorySideOf(je, new Set((await inventoryAccountSet(tx)).map((a) => a.id)));
}

/** The item's open rows this decision takes: a settlement closes those from before the baseline with it. */
async function rowsOfItem(tx: Tx, { row }: ApprovedRow): Promise<{ before: LegacyQueueRow[]; since: LegacyQueueRow[] }> {
  const itemId = idOf(row.key);
  const rows = byItem(await findLegacyCogsQueues(tx, { itemIds: [itemId] })).get(itemId) ?? [];
  const { before, since } = splitAtBaseline(rows, (await valuationBaselineDays(tx, [itemId])).get(itemId));
  return { before: row.cls === 'review' ? [] : before, since };
}

// ---- preview ----

async function effectiveLines(tx: Tx, lines: readonly RepairJournalLine[], fiscalYear: string): Promise<EffectiveLine[]> {
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return lines.flatMap(({ accountId, debit, credit }) => {
    const a = accounts.get(accountId);
    return a ? [{
      accountNumber: a.accountNumber, accountName: a.name, rootType: a.rootType, fiscalYear,
      debit: new Prisma.Decimal(String(debit ?? 0)), credit: new Prisma.Decimal(String(credit ?? 0)),
    }] : [];
  });
}

async function correctionLines(tx: Tx, je: LegacySettleJournal): Promise<readonly RepairJournalLine[]> {
  if (!je.value) return closedYearLines(tx, (await inventorySide(tx, je))!);
  return (await planRepairRevaluation(tx, revaluationOf(je, (await postableMappedAccount(tx, 'RETAINED_EARNINGS')).id))).lines;
}

/** The value row taken back against Retained Earnings. */
const revaluationOf = (je: LegacySettleJournal, retainedId: string) => ({
  itemId: je.itemId, delta: je.value!.valueDelta.neg(), counter: { accountId: retainedId }, origin: { fiscalYearId: je.journal.fiscalYearId, closed: true },
});

async function settleLines(tx: Tx, item: ApprovedRow): Promise<RepairJournalLine[]> {
  const { item: stock, differential } = settlementOf((await rowsOfItem(tx, item)).since);
  if (differential.isZero()) return [];
  const inventoryId = await inventoryAccountFor(tx, stock);
  if (!inventoryId) throw missingMappingError('INVENTORY');
  const [cogs, inventory] = differential.gt(0) ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  return [{ accountId: (await cogsAccountFor(tx)).id, [cogs]: differential.abs() }, { accountId: inventoryId, [inventory]: differential.abs() }];
}

async function preview(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  const today = async () => (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  if (item.decision === 'settle') return effectiveLines(tx, await settleLines(tx, item), await today());
  if (item.row.action === 'correct-journal') return effectiveLines(tx, await correctionLines(tx, await journalOf(tx, item.row.key)), await today());
  if (item.row.action !== 'void-journal') return [];
  const { journal } = await journalOf(tx, item.row.key);
  return effectiveLines(tx, journal.items.map((i) => ({ accountId: i.accountId, debit: String(i.credit), credit: String(i.debit) })), journal.fiscalYear.name);
}

// ---- apply ----

async function lock(tx: Tx, items: readonly ApprovedRow[], scope: LegacyCogsScope): Promise<void> {
  const [queueIds, itemIds, journalIds] = [idsOf(items, 'Q-'), idsOf(items, 'ITEM-'), idsOf(items, 'JV-')];
  const queues = (await findLegacyCogsQueues(tx, scope)).filter((q) => queueIds.includes(q.id) || itemIds.includes(q.inventoryItemId));
  const journals = await findCancelledSettleJournals(tx, { journalIds });
  const invoiceIds = [
    ...queues.map((q) => q.salesInvoiceId), ...journals.flatMap((j) => j.journal.cogsBackfillSettlements.map((s) => s.queue.salesInvoice.id)),
  ];
  await tx.$queryRaw`SELECT id FROM sales_invoices WHERE id = ANY(${[...new Set(invoiceIds)]}::text[]) ORDER BY id FOR SHARE`;

  const role = await inventoryAccountFor(tx, { accountId: null });
  const inventoryIds = new Set((await inventoryAccountSet(tx)).map((a) => a.id));
  const accountIds = journals.filter((j) => !j.value).flatMap((j) => inventorySideOf(j, inventoryIds)?.accountId ?? []);
  const measured = await tx.inventoryItem.findMany({
    where: { OR: [{ accountId: { in: accountIds } }, ...(role && accountIds.includes(role) ? [{ accountId: null }] : [])] }, select: { id: true },
  });
  await lockInventoryRows(tx, { itemIds: [...queues.map((q) => q.inventoryItemId), ...journals.map((j) => j.itemId), ...measured.map((i) => i.id)] });
}

type QueueState = Parameters<typeof queueFacts>[0];

/** Closes one queue row; no journal, so its undo only puts the columns back. */
async function writeQueue(
  tx: Tx, ctx: RepairRunContext, action: string, row: QueueState, data: { status: string; settledAt: Date | null; qtyPending?: number },
): Promise<void> {
  const after = await tx.cogsBackfillQueue.update({ where: { id: row.id }, data });
  await recordRepairItem(tx, ctx, {
    action, entityType: 'CogsBackfillQueue', entityId: row.id, before: queueFacts(row), after: queueFacts(after), undo: { kind: 'restore-columns' },
  });
}

async function closeQueues(tx: Tx, ctx: RepairRunContext, rows: readonly QueueState[]): Promise<void> {
  for (const r of rows) await writeQueue(tx, ctx, 'close-queue', r, { status: 'Settled', qtyPending: 0, settledAt: repairDate({ now: ctx.now }) });
}

/** The queue rows of a settlement and the status of its journal, as the undo compares them. */
async function settlementState(tx: Tx, queueIds: readonly string[], journalId: string | null) {
  const rows = await tx.cogsBackfillQueue.findMany({ where: { id: { in: [...queueIds] } }, orderBy: { id: 'asc' } });
  const journal = journalId ? await tx.journalEntry.findUnique({ where: { id: journalId }, select: { status: true } }) : null;
  return { queues: rows.map(queueFacts), journal: journal?.status ?? null };
}

async function applyItem(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult> {
  const { before, since } = await rowsOfItem(tx, item);
  await closeQueues(tx, ctx, before);
  if (item.decision === 'close') {
    await closeQueues(tx, ctx, since);
    return {};
  }
  const { item: stock, qty, unitCost } = settlementOf(since);
  const queueIds = since.map((r) => r.id);
  const refId = `${ctx.runId}-${stock.id}`;
  const facts = await settlementState(tx, queueIds, null);
  const settled = await settleCogsBackfillForItem(tx, {
    itemId: stock.id, qtyAvailable: qty.toNumber(), unitCostNow: unitCost, userId: ctx.operatorId, settleDate: repairDate({ now: ctx.now }),
    source: { type: 'Repair', refId, refNo: ctx.script, journal: { sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.repair(ctx.script, 'settle', refId) } },
  });
  const journalId = settled?.journalEntryId ?? null;
  await recordRepairItem(tx, ctx, {
    action: 'settle-item', entityType: 'InventoryItem', entityId: stock.id, before: facts, after: await settlementState(tx, queueIds, journalId),
    undo: { kind: 'reverse-cogs-settle', triggerRefId: refId, queueIds, journalId },
  });
  return { journalIds: journalId ? [journalId] : [] };
}

async function voidJournal(tx: Tx, je: LegacySettleJournal, ctx: RepairRunContext): Promise<void> {
  const { id, entryNumber, cogsBackfillSettlements: settlements } = je.journal;
  await assertRepairPeriodsOpen(tx, await periodRefsOf(tx, je));
  await voidCogsSettlementJournals(tx, [id], trailOf(ctx, 'Penyelesaian HPP milik Invoice batal'));
  await tx.cogsBackfillSettlement.deleteMany({ where: { journalEntryId: id } });
  await recordRepairItem(tx, ctx, {
    action: 'void-journal', entityType: 'JournalEntry', entityId: id, undo: null,
    before: { status: 'Submitted', entryNumber, valueDelta: je.value?.valueDelta, settlements: settlements.map(({ queue: _queue, ...s }) => s) }, after: { status: 'Cancelled' },
  });
}

/** Corrects a journal of a closed year today; the journal itself and its settlement rows stay as they are. */
async function correctJournal(tx: Tx, je: LegacySettleJournal, ctx: RepairRunContext): Promise<StepResult> {
  const { id, entryNumber, fiscalYearId } = je.journal;
  const common = {
    kind: COGS_CLOSED_KIND, id, narration: `jurnal penyelesaian HPP ${entryNumber} milik Invoice batal`, origin: { fiscalYearId, closed: true },
    createdBy: ctx.operatorId, now: ctx.now,
  };
  const change = { action: 'correct-journal', entityType: 'JournalEntry', before: null, after: { status: 'Submitted' } };
  if (je.value) {
    const { id: retainedId } = await postableMappedAccount(tx, 'RETAINED_EARNINGS');
    const { journalId, movementId } = await repairRevaluation(tx, ctx, { ...common, ...revaluationOf(je, retainedId) });
    await recordRepairItem(tx, ctx, { ...change, entityId: journalId, undo: { kind: 'reverse-movement', corrects: id, movementId, itemId: je.itemId } });
    return { journalIds: [journalId] };
  }
  const { journalId } = await postRepairJournal(tx, ctx, { ...common, lines: await closedYearLines(tx, (await inventorySide(tx, je))!), allowInventory: 'align' });
  await recordRepairItem(tx, ctx, { ...change, entityId: journalId, undo: { kind: 'void-journal', corrects: id } });
  return { journalIds: [journalId] };
}

async function apply(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult | void> {
  const { action, key } = item.row;
  if (action === 'settle-item') return applyItem(tx, item, ctx);
  if (action === 'correct-journal') return correctJournal(tx, await journalOf(tx, key), ctx);
  if (action === 'void-journal') return voidJournal(tx, await journalOf(tx, key), ctx);
  if (action === 'leave') return; // 'accept': the decision itself is what 11.I2 reads.
  const row = await tx.cogsBackfillQueue.findUniqueOrThrow({ where: { id: idOf(key) } });
  await (action === 'cancel-queue' ? writeQueue(tx, ctx, action, row, { status: 'Cancelled', settledAt: null }) : closeQueues(tx, ctx, [row]));
}

// ---- undo ----

const journalPeriod = async (tx: Tx, id: string | null) => {
  const journal = id ? await tx.journalEntry.findUnique({ where: { id }, select: { date: true, fiscalYearId: true } }) : null;
  return journal ? [journal] : [];
};
const journalStatus = (tx: Tx, id: string) => tx.journalEntry.findUnique({ where: { id }, select: { status: true } });

interface SettleUndo { triggerRefId: string; queueIds: string[]; journalId: string | null }
interface RevaluationUndo { movementId: string; itemId: string }

const UNDO_REASON = 'Undo perbaikan data lama';

/** Refused with REVERSAL_NEEDS_TRUE_UP when goods of the item went out since the repair. */
const undo: UndoHandlers = {
  'reverse-cogs-settle': {
    periods: (tx, { undo: spec }) => journalPeriod(tx, (spec as unknown as SettleUndo).journalId),
    lock: async (tx, items) => { await lockInventoryRows(tx, { itemIds: items.map((i) => i.entityId) }); },
    current: (tx, { undo: spec }) => {
      const { queueIds, journalId } = spec as unknown as SettleUndo;
      return settlementState(tx, queueIds, journalId);
    },
    undo: async (tx, { undo: spec }, ctx) => {
      await reverseCogsSettlementsByTrigger(tx, 'Repair', (spec as unknown as SettleUndo).triggerRefId, trailOf(ctx, UNDO_REASON));
    },
  },
  'reverse-movement': {
    periods: (tx, item) => journalPeriod(tx, item.entityId),
    lock: async (tx, items) => { await lockInventoryRows(tx, { itemIds: items.map((i) => (i.undo as unknown as RevaluationUndo).itemId) }); },
    current: (tx, item) => journalStatus(tx, item.entityId),
    undo: async (tx, item, ctx) => {
      await reverseMovement(tx, (item.undo as unknown as RevaluationUndo).movementId, { userId: ctx.operatorId });
      await voidRepairJournal(tx, item.entityId, trailOf(ctx, UNDO_REASON));
    },
  },
  'void-journal': {
    periods: (tx, item) => journalPeriod(tx, item.entityId),
    current: (tx, item) => journalStatus(tx, item.entityId),
    undo: async (tx, item, ctx) => { await voidRepairJournal(tx, item.entityId, trailOf(ctx, UNDO_REASON)); },
  },
  'restore-columns': {
    periods: async () => [],
    current: async (tx, item) => {
      const row = await tx.cogsBackfillQueue.findUnique({ where: { id: item.entityId } });
      return row && queueFacts(row);
    },
    undo: async (tx, item) => {
      const { status, qtyPending, settledAt } = item.before as { status: string; qtyPending: string; settledAt: string | null };
      await tx.cogsBackfillQueue.update({ where: { id: item.entityId }, data: { status, qtyPending, settledAt: settledAt && new Date(settledAt) } });
    },
  },
};

/** Everything of the script but its name and version; `scope` limits the plan to a test's items. */
export function cogsQueueRepair(scope: LegacyCogsScope = {}) {
  const plan = (tx: Tx) => planCogsQueueLegacy(tx, scope);
  const step: RepairStep = {
    ledger: true,
    lock: (tx, items) => lock(tx, items, scope),
    current: async (tx) => new Map((await plan(tx)).map((r) => [r.key, r.fingerprint])),
    // Only a voided journal: a corrected one of a closed year stays as it is, with its ledger rows of two years if it has them.
    journalIds: ({ row }) => (row.action === 'void-journal' ? [idOf(row.key)] : []),
    apply,
  };
  return { plan, preview, step, undo };
}
