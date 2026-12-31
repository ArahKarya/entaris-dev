// What the scripts before e12-delivery-cost-transition and e11-inventory-gl-align still have to decide: both
// post what those leave over, so neither starts while one of their rows has no decision. Reads only.
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { COGS_QUEUE_SCRIPT, type LegacyCogsScope } from '../inventory/legacyCogsQueue';
import { CANCELLED_PI_REVISIONS_SCRIPT, type RevisionScope } from './cancelledPiRevisionFacts';
import { planCancelledPiRevisions } from './cancelledPiRevisions';
import { planCogsQueueLegacy } from './cogsQueueLegacy';
import { DELIVERY_ORDER_SPLIT_SCRIPT, planDeliveryOrderSplit, type SplitScope } from './deliveryOrderSplit';
import { loadRepairDecisions, type LoadedRepairDecision } from './repairDecisions';
import { needsApproval, type RepairPlanRow, type Tx } from './repairPlan';

export interface DocumentScope {
  cogs: LegacyCogsScope;
  notes: SplitScope;
  revisions: RevisionScope;
  itemIds?: string[];
}

/** Items posting to the accounts. */
export async function itemsOn(tx: Tx, accountIds: readonly string[]): Promise<string[]> {
  const role = await inventoryAccountFor(tx, { accountId: null });
  const items = await tx.inventoryItem.findMany({
    where: { OR: [{ accountId: { in: [...accountIds] } }, ...(role && accountIds.includes(role) ? [{ accountId: null }] : [])] }, select: { id: true },
  });
  return items.map((i) => i.id);
}

/** The documents on these inventory accounts; the whole book without them. */
export async function documentScope(tx: Tx, accountIds: readonly string[] | undefined): Promise<DocumentScope> {
  if (!accountIds) return { cogs: {}, notes: {}, revisions: {} };
  const itemIds = await itemsOn(tx, accountIds);
  const notes = await tx.deliveryOrder.findMany({ where: { items: { some: { inventoryItemId: { in: itemIds } } } }, select: { id: true } });
  const lines = await tx.journalItem.findMany({ where: { accountId: { in: [...accountIds] } }, select: { journalEntryId: true }, distinct: ['journalEntryId'] });
  return { itemIds, cogs: { itemIds }, notes: { deliveryOrderIds: notes.map((n) => n.id) }, revisions: { journalIds: lines.map((l) => l.journalEntryId) } };
}

export interface DecidedRows {
  rows: readonly RepairPlanRow[];
  decisions: ReadonlyMap<string, LoadedRepairDecision>;
}

export interface EarlierRepairs { cogs: DecidedRows; notes: DecidedRows; revisions: DecidedRows }

/** Throws while a run of one of them has no end (loadRepairDecisions). */
export async function loadEarlierRepairs(tx: Tx, now: Date, scope: DocumentScope): Promise<EarlierRepairs> {
  return {
    cogs: { rows: await planCogsQueueLegacy(tx, now, scope.cogs), decisions: await loadRepairDecisions(tx, COGS_QUEUE_SCRIPT) },
    notes: { rows: await planDeliveryOrderSplit(tx, now, scope.notes), decisions: await loadRepairDecisions(tx, DELIVERY_ORDER_SPLIT_SCRIPT) },
    revisions: { rows: await planCancelledPiRevisions(tx, null, scope.revisions), decisions: await loadRepairDecisions(tx, CANCELLED_PI_REVISIONS_SCRIPT) },
  };
}

const NAMED = 5;
export const named = (names: readonly string[]): string => names.slice(0, NAMED).join(', ') + (names.length > NAMED ? `, ... (${names.length})` : '');

/** Rows a script would still write or ask about, without a decision on record. */
export const undecided = ({ rows, decisions }: DecidedRows): string[] =>
  rows.filter((r) => needsApproval(r) && !decisions.has(r.key)).map((r) => String(r.detail.document ?? r.key));

export function undecidedRepairs({ cogs, notes, revisions }: EarlierRepairs): string[] {
  return [
    { script: COGS_QUEUE_SCRIPT, what: 'old COGS queue rows or settlement journals', names: undecided(cogs) },
    { script: DELIVERY_ORDER_SPLIT_SCRIPT, what: 'partly billed Surat Jalan', names: undecided(notes) },
    // One of a closed year is corrected with its value row, which leaves the gap as it is.
    { script: CANCELLED_PI_REVISIONS_SCRIPT, what: 'price revisions of cancelled invoices', names: undecided({ ...revisions, rows: revisions.rows.filter((r) => !r.yearClosed) }) },
  ].filter((w) => w.names.length > 0).map((w) => `${w.what} without a decision, run ${w.script} first: ${named(w.names)}`);
}
