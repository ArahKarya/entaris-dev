// The settlement of an item's old COGS queue in the years its goods were sold in (step 12, number 24). Every
// row is settled at the average of now, as settleCogsBackfillForItem does, but posted where the correction of
// its sale day belongs (services/correctionTarget.ts): on that day against COGS while the year can still be
// corrected, else against retained earnings in the oldest year still open. Rows of one day and account share a
// journal; all of them carry one trigger, which is what the undo and findRepairSettlements go by.
import Decimal from 'decimal.js';
import { fiscalYearOn } from '../../utils/periodGuard';
import { businessDayOf, startOfBusinessDay } from '../../utils/businessDate';
import { LEGACY_COGS_SETTLE, NEAR_ZERO_AMT, settleDifferential } from '../cogsBackfillService';
import { deliveryDays } from '../deliveryDays';
import { linkMovementJournal, postRevaluation } from '../inventory/inventoryLedger';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import type { LegacyQueueRow } from '../inventory/legacyCogsQueue';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { postJournal } from '../ledger/postJournal';
import { cogsAccountFor, postableMappedAccount } from '../ledger/systemRoleAccounts';
import { missingMappingError } from '../systemAccounts';
import { correctionTargetNoLock } from './correctionDay';
import type { RepairRunContext } from './repairBatch';
import type { Tx } from './repairPlan';

const ZERO = new Decimal(0);

export type SaleDays = ReadonlyMap<string, string>;

/** Queue row id -> the day its goods left: the delivery day of the note the Invoice bills them from, else the Invoice date. */
export async function saleDaysOf(tx: Tx, rows: readonly LegacyQueueRow[]): Promise<SaleDays> {
  const lines = await tx.salesInvoiceItem.findMany({
    where: { salesInvoiceId: { in: [...new Set(rows.map((r) => r.salesInvoiceId))] }, deliveryOrderItemId: { not: null } },
    select: { salesInvoiceId: true, inventoryItemId: true, deliveryOrderItem: { select: { deliveryOrderId: true } } },
  });
  const days = await deliveryDays(tx, lines.flatMap((l) => l.deliveryOrderItem?.deliveryOrderId ?? []));
  return new Map(rows.map((r) => {
    const own = lines.filter((l) => l.salesInvoiceId === r.salesInvoiceId && l.inventoryItemId === r.inventoryItemId)
      .flatMap((l) => days.get(l.deliveryOrderItem?.deliveryOrderId ?? '') ?? []).sort();
    return [r.id, own[0] ?? businessDayOf(r.salesInvoice.date)];
  }));
}

/** The rows of one posting day and counter account. */
export interface SettlePart {
  day: string;
  contra: 'ORIGIN' | 'RETAINED_EARNINGS';
  rows: LegacyQueueRow[];
  /** + moves value from stock to the counter account. */
  differential: Decimal;
}

const differentialOf = (r: LegacyQueueRow): Decimal =>
  settleDifferential(new Decimal(r.qtyPending.toString()), Number(r.inventoryItem.averageCost), r.costAtSale.toString());

/** The journals of a settlement, those that raise the stock value first; or why one of the days takes none. */
export async function settlePartsOf(tx: Tx, rows: readonly LegacyQueueRow[], days: SaleDays, now: Date): Promise<SettlePart[] | string> {
  const parts = new Map<string, SettlePart>();
  for (const row of rows) {
    const target = await correctionTargetNoLock(tx, days.get(row.id)!, now);
    if (target.kind === 'REFUSED') return `${target.code}: ${target.message}`;
    const { day, contra } = target;
    const key = `${day} ${contra}`;
    const part = parts.get(key) ?? { day, contra, rows: [], differential: ZERO };
    parts.set(key, { ...part, rows: [...part.rows, row], differential: part.differential.plus(differentialOf(row)) });
  }
  return [...parts.values()].sort((a, b) => a.differential.comparedTo(b.differential) || a.day.localeCompare(b.day));
}

/** What the reader of the CSV and the fingerprint see of a part. */
export const partText = ({ day, contra, differential }: SettlePart): string => `${day} ${contra === 'ORIGIN' ? 'COGS' : 'retained earnings'} ${differential.toFixed(2)}`;

interface PartLine { accountId: string; debit?: string; credit?: string }

/** Lines of the journal of a part; none when it comes to nothing. */
export async function partLines(tx: Tx, { contra, rows, differential }: SettlePart): Promise<PartLine[]> {
  if (differential.abs().lt(NEAR_ZERO_AMT)) return [];
  const inventoryId = await inventoryAccountFor(tx, rows[0].inventoryItem);
  if (!inventoryId) throw missingMappingError('INVENTORY');
  const counter = contra === 'ORIGIN' ? await cogsAccountFor(tx) : await postableMappedAccount(tx, 'RETAINED_EARNINGS');
  const [toCounter, toStock] = differential.gt(0) ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  return [{ accountId: counter.id, [toCounter]: differential.abs().toFixed(2) }, { accountId: inventoryId, [toStock]: differential.abs().toFixed(2) }];
}

async function postPart(tx: Tx, part: SettlePart, sourceId: string, refId: string, ctx: RepairRunContext): Promise<string | null> {
  const lines = await partLines(tx, part);
  if (lines.length === 0) return null;
  const { inventoryItem: item } = part.rows[0];
  const date = new Date(part.day);
  const fiscalYear = await fiscalYearOn(tx, startOfBusinessDay(part.day));
  const { movement } = await postRevaluation(tx, {
    itemId: item.id, date, fiscalYearId: fiscalYear!.id, createdById: ctx.operatorId, delta: part.differential.negated(),
    referenceType: LEGACY_COGS_SETTLE, referenceId: refId, referenceNumber: ctx.script, notes: `Penyelesaian antrean HPP lama ${part.rows.length} entri`, wholeToInventory: true,
  });
  const { journal } = await postJournal(tx, {
    date, narration: `Penyelesaian antrean HPP lama ${item.name}: ${part.rows.map((r) => r.salesInvoice.invoiceNumber).join(', ')}`, lines,
    sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.repair(ctx.script, 'settle', sourceId), createdBy: ctx.operatorId, accountRule: DOCUMENT_RULE, partyRule: 'off', now: ctx.now,
  });
  await linkMovementJournal(tx, movement.id, journal.id);
  return journal.id;
}

/** Posts the parts and closes their rows. Returns the journals. */
export async function postSettlement(tx: Tx, parts: readonly SettlePart[], refId: string, ctx: RepairRunContext): Promise<string[]> {
  // Before the first value row, which findRepairSettlements must not take for one that was there already.
  const createdAt = new Date();
  const journalIds: string[] = [];
  for (const [i, part] of parts.entries()) {
    const journalEntryId = await postPart(tx, part, i === 0 ? refId : `${refId}-${i + 1}`, refId, ctx);
    if (journalEntryId) journalIds.push(journalEntryId);
    for (const row of part.rows) {
      await tx.cogsBackfillQueue.update({ where: { id: row.id }, data: { qtyPending: 0, status: 'Settled', settledAt: new Date(part.day) } });
      await tx.cogsBackfillSettlement.create({
        data: {
          queueId: row.id, qtySettled: row.qtyPending, costAtSettle: row.inventoryItem.averageCost, differential: differentialOf(row).toFixed(2), journalEntryId, createdAt,
          triggerSource: 'Repair', triggerRefId: refId, triggerRefNo: ctx.script,
        },
      });
    }
  }
  return journalIds;
}
