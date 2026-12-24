// Writes and undoes the rows of cogsQueueLegacy.ts (plan step 11 PR-11.I1). The value book and the ledger
// move only through the settlement's own functions (cogsBackfillService.ts, cogsBackfillReverse.ts),
// repairRevaluation and postRepairJournal.
//
// Locks (inventory/stockLocks.ts): the invoices (1), so no cancel changes the queue meanwhile; every item
// of the batch, and for a ledger-only correction every item of its account, whose value the gap is
// measured with (2); numbers (3) and accounts (4) inside the postings.
import { Prisma } from '@prisma/client';
import { cancelTrail } from '../../utils/cancelClaim';
import { BusinessError } from '../../utils/errors';
import { fiscalYearOn } from '../../utils/periodGuard';
import { reverseCogsSettlementsByTrigger, voidCogsSettlementJournals } from '../cogsBackfillReverse';
import { settleCogsBackfillForItem } from '../cogsBackfillService';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { REVERSAL_NEEDS_TRUE_UP, reverseMovement } from '../inventory/inventoryLedger';
import { NEGATIVE_STOCK_SETTLE_REFERENCE } from '../inventory/inventoryValueMath';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import {
  COGS_CLOSED_KIND, COGS_QUEUE_SCRIPT, findCancelledSettleJournals, findLegacyCogsQueues, findRepairSettlements, type LegacyCogsScope, type LegacyQueueRow, type LegacySettleJournal,
} from '../inventory/legacyCogsQueue';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { lockInventoryRows } from '../inventory/stockLocks';
import { sourceKeys } from '../ledger/journalSource';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { missingMappingError } from '../systemAccounts';
import {
  byItem, correctionLines, inventorySideOf, periodRefsOf, planCogsQueueLegacy, queueFacts, revaluationOf, settlementOf, splitAtBaseline,
} from './cogsQueueLegacy';
import { VALUE_CORRECTION_SCRIPT } from './inventoryValueCorrection';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { assertRepairPeriodsOpen, type Tx } from './repairPlan';
import { REPAIR_REVALUATION_REFERENCE, repairRevaluation } from './repairRevaluation';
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
  if (item.row.action === 'correct-journal') {
    const je = await journalOf(tx, item.row.key);
    return effectiveLines(tx, await correctionLines(tx, je, await inventorySide(tx, je)), await today());
  }
  if (item.row.action !== 'void-journal') return [];
  const { journal } = await journalOf(tx, item.row.key);
  return effectiveLines(tx, journal.items.map((i) => ({ accountId: i.accountId, debit: String(i.credit), credit: String(i.debit) })), journal.fiscalYear.name);
}

// ---- apply ----

const lockInvoices = (tx: Tx, ids: readonly string[]) =>
  tx.$queryRaw`SELECT id FROM sales_invoices WHERE id = ANY(${[...new Set(ids)]}::text[]) ORDER BY id FOR SHARE`;

async function lock(tx: Tx, items: readonly ApprovedRow[], scope: LegacyCogsScope): Promise<void> {
  const [queueIds, itemIds, journalIds] = [idsOf(items, 'Q-'), idsOf(items, 'ITEM-'), idsOf(items, 'JV-')];
  const queues = (await findLegacyCogsQueues(tx, scope)).filter((q) => queueIds.includes(q.id) || itemIds.includes(q.inventoryItemId));
  const journals = await findCancelledSettleJournals(tx, { journalIds });
  const invoiceIds = [
    ...queues.map((q) => q.salesInvoiceId), ...journals.flatMap((j) => j.journal.cogsBackfillSettlements.map((s) => s.queue.salesInvoice.id)),
  ];
  await lockInvoices(tx, invoiceIds);

  const role = await inventoryAccountFor(tx, { accountId: null });
  const inventoryIds = new Set((await inventoryAccountSet(tx)).map((a) => a.id));
  const accountIds = journals.filter((j) => !j.value).flatMap((j) => inventorySideOf(j, inventoryIds)?.accountId ?? []);
  const measured = await tx.inventoryItem.findMany({
    where: { OR: [{ accountId: { in: accountIds } }, ...(role && accountIds.includes(role) ? [{ accountId: null }] : [])] }, select: { id: true },
  });
  await lockInventoryRows(tx, { itemIds: [...queues.map((q) => q.inventoryItemId), ...journals.map((j) => j.itemId), ...measured.map((i) => i.id)] });
}

type QueueState = Parameters<typeof queueFacts>[0] & { inventoryItemId: string };

/** What the undo needs to see that a stock-in settled the item's negative stock since: while its queue is open none does. */
interface ReopenGuard { itemId: string; settledBefore: string[] }

const windowsSettled = (tx: Tx, itemId: string, except: readonly string[] = []) => tx.stockMovement.findMany({
  where: { itemId, movementType: 'Revaluation', referenceType: NEGATIVE_STOCK_SETTLE_REFERENCE, isCancelled: false, id: { notIn: [...except] } }, select: { id: true },
});
const reopenGuard = async (tx: Tx, itemId: string): Promise<ReopenGuard> =>
  ({ itemId, settledBefore: (await windowsSettled(tx, itemId)).map((m) => m.id) });

/** Closes one queue row; no journal, so its undo only puts the columns back. */
async function writeQueue(
  tx: Tx, ctx: RepairRunContext, action: string, row: QueueState, data: { status: string; settledAt: Date | null; qtyPending?: number }, guard?: ReopenGuard,
): Promise<void> {
  const after = await tx.cogsBackfillQueue.update({ where: { id: row.id }, data });
  await recordRepairItem(tx, ctx, {
    action, entityType: 'CogsBackfillQueue', entityId: row.id, before: queueFacts(row), after: queueFacts(after), undo: { kind: 'restore-columns', ...guard },
  });
}

/** Closes rows of valid invoices. */
async function closeQueues(tx: Tx, ctx: RepairRunContext, rows: readonly QueueState[]): Promise<void> {
  const data = { status: 'Settled', qtyPending: 0, settledAt: repairDate({ now: ctx.now }) };
  for (const r of rows) await writeQueue(tx, ctx, 'close-queue', r, data, await reopenGuard(tx, r.inventoryItemId));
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
    undo: { kind: 'reverse-cogs-settle', triggerRefId: refId, queueIds, journalId, ...await reopenGuard(tx, stock.id) },
  });
  return { journalIds: journalId ? [journalId] : [] };
}

async function voidJournal(tx: Tx, je: LegacySettleJournal, ctx: RepairRunContext): Promise<void> {
  const { id, entryNumber, cogsBackfillSettlements: settlements } = je.journal;
  await assertRepairPeriodsOpen(tx, (await periodRefsOf(tx, je)).all);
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
  const { journalId } = await postRepairJournal(tx, ctx, { ...common, lines: await correctionLines(tx, je, await inventorySide(tx, je)), allowInventory: 'align' });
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

interface SettleUndo extends ReopenGuard { triggerRefId: string; queueIds: string[]; journalId: string | null }
interface RevaluationUndo { movementId: string; itemId: string }

const UNDO_REASON = 'Undo perbaikan data lama';

/**
 * Invoices, then items of all changes at once (stockLocks.ts 1 and 2), whatever their kind: an invoice
 * cancel or a stock-in meanwhile would change the queue under the undo.
 */
async function lockUndo(tx: Tx, _own: readonly RepairItemRecord[], all: readonly RepairItemRecord[]): Promise<void> {
  const specs = all.map((i) => i.undo as Partial<SettleUndo> | null);
  const queueIds = [...all.filter((i) => i.entityType === 'CogsBackfillQueue').map((i) => i.entityId), ...specs.flatMap((s) => s?.queueIds ?? [])];
  const queues = await tx.cogsBackfillQueue.findMany({ where: { id: { in: queueIds } }, select: { salesInvoiceId: true, inventoryItemId: true } });
  await lockInvoices(tx, queues.map((q) => q.salesInvoiceId));
  await lockInventoryRows(tx, { itemIds: [...queues.map((q) => q.inventoryItemId), ...specs.flatMap((s) => s?.itemId ?? [])] });
}

/** Refuses to reopen a queue whose oversold units a stock-in has settled since: they would be settled a second time. */
async function assertNotSettledSince(tx: Tx, { itemId, settledBefore }: Partial<ReopenGuard>): Promise<void> {
  if (!itemId || (await windowsSettled(tx, itemId, settledBefore)).length === 0) return;
  throw new BusinessError(
    'Undo ditolak: stok minus item ini sudah diselesaikan barang masuk sesudah antrean HPP-nya ditutup, jadi antrean itu tidak bisa dibuka lagi.', REVERSAL_NEEDS_TRUE_UP, 409,
  );
}

export const REPAIR_VALUE_CORRECTED_SINCE = 'REPAIR_VALUE_CORRECTED_SINCE';

/**
 * Refuses to undo a settlement while a value correction of the item made after it stands: its amount may
 * leave out what the settlement took to COGS. The undo would bring that back into the stock value, where no
 * script would find it, because the finding counts as corrected.
 */
async function assertNotCorrectedSince(tx: Tx, itemId: string, runId: string): Promise<void> {
  const settlement = (await findRepairSettlements(tx, [itemId])).find((s) => s.runId === runId);
  if (!settlement) return;
  const later = await tx.stockMovement.findMany({
    where: { itemId, referenceType: REPAIR_REVALUATION_REFERENCE, referenceNumber: VALUE_CORRECTION_SCRIPT, isCancelled: false, createdAt: { gt: settlement.at } },
    select: { referenceId: true, item: { select: { code: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  if (later.length === 0) return;
  throw new BusinessError(
    `Undo ditolak: nilai item ${later[0].item.code} sudah dikoreksi ${VALUE_CORRECTION_SCRIPT} sesudah antrean HPP-nya diselesaikan. Undo dulu run ${[...new Set(later.map((r) => r.referenceId))].join(', ')}, lalu run ini.`,
    REPAIR_VALUE_CORRECTED_SINCE, 409,
  );
}

/** Refused with REVERSAL_NEEDS_TRUE_UP when goods of the item went out, or its negative stock was settled, since the repair. */
const undo: UndoHandlers = {
  'reverse-cogs-settle': {
    periods: (tx, { undo: spec }) => journalPeriod(tx, (spec as unknown as SettleUndo).journalId),
    lock: lockUndo,
    current: (tx, { undo: spec }) => {
      const { queueIds, journalId } = spec as unknown as SettleUndo;
      return settlementState(tx, queueIds, journalId);
    },
    undo: async (tx, { undo: spec }, ctx) => {
      await assertNotSettledSince(tx, spec as unknown as SettleUndo);
      await assertNotCorrectedSince(tx, (spec as unknown as SettleUndo).itemId, ctx.runId);
      await reverseCogsSettlementsByTrigger(tx, 'Repair', (spec as unknown as SettleUndo).triggerRefId, trailOf(ctx, UNDO_REASON));
    },
  },
  'reverse-movement': {
    periods: (tx, item) => journalPeriod(tx, item.entityId),
    lock: lockUndo,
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
    lock: lockUndo,
    current: async (tx, item) => {
      const row = await tx.cogsBackfillQueue.findUnique({ where: { id: item.entityId } });
      return row && queueFacts(row);
    },
    undo: async (tx, item) => {
      await assertNotSettledSince(tx, item.undo as Partial<ReopenGuard>);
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
