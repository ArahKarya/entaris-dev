import { unlinkTemporaryNotesFromDoInTx } from './temporaryDeliveryNote';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { assertPeriodOpen } from '../utils/periodGuard';
import { recomputeDeliveredQtyInTx } from './salesOrderDelivery';
import { logger } from '../lib/logger';
import { claimCancel } from '../utils/cancelClaim';
import { lockInventoryRows } from './inventory/stockLocks';
import { reverseMovement, type ReverseResult } from './inventory/inventoryLedger';
import { postReversalValueJournals } from './inventory/reversalValueJournal';
import { assertCostAccountsKept, lockNoteAccounts, voidNoteCostInTx } from './deliveryCost';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { deliveryDays } from './deliveryDays';
import { assertNoteUnused } from './deliveryOrderRules';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import type { CancelTrail } from '../utils/cancelClaim';

type Tx = Prisma.TransactionClient;

/**
 * Cancel a submitted delivery order: rejected while anything of it is billed, returned or closed.
 * Each line's Out is taken back through the value ledger (quantity and value) and the note's cost
 * journal is voided. When goods of the item went out after the line, the value they took differently
 * comes back as a true-up against COGS (E3-R8), dated today. Caller owns the transaction.
 */
export async function cancelDeliveryOrderInTx(
  tx: Tx,
  doId: string,
  userId: string,
  trail: CancelTrail = { cancelledById: userId, cancelReason: null },
): Promise<{ id: string; status: 'Cancelled' }> {
  const current = await tx.deliveryOrder.findUnique({ where: { id: doId }, select: { status: true } });
  if (!current) throw new BusinessError('Surat jalan tidak ditemukan.');
  if (current.status === 'Cancelled') {
    throw new BusinessError('Surat jalan sudah dibatalkan.');
  }
  // First write, and before the SO recompute below so the cancelled note's lines drop out of it.
  await claimCancel(tx.deliveryOrder, doId, { status: 'Cancelled', cancelledAt: new Date() });
  // Read again after the claim: an invoice submit that billed the note, or an edit that replaced
  // its lines, committed while the claim waited for the row and must be seen here.
  const deliveryOrder = await tx.deliveryOrder.findUniqueOrThrow({
    where: { id: doId },
    include: {
      items: {
        include: { stockMovement: true },
      },
    },
  });
  assertNoteUnused(deliveryOrder);
  await assertCostAccountsKept(tx, doId);
  // By date: the stored fiscal year can be stale after an older edit moved the note.
  await assertPeriodOpen(tx, { date: deliveryOrder.date }, 'surat jalan');

  const deliveryDay = (await deliveryDays(tx, [doId])).get(doId)!;

  // Lock the items of the lines being returned (an Out reversal needs no stock check).
  const returning = deliveryOrder.items.filter((line) => line.inventoryItemId && line.stockMovement && !line.stockMovement.isCancelled);
  await lockInventoryRows(tx, {
    itemIds: returning.map((line) => line.inventoryItemId!),
    pairs: returning.flatMap((line) => (line.warehouseId ? [{ itemId: line.inventoryItemId!, warehouseId: line.warehouseId }] : [])),
  });

  // The stock-0 residue rule judges an item after all of its lines are back, not after each.
  const reversible = deliveryOrder.items.filter((line) => line.stockMovement && !line.stockMovement.isCancelled);
  const lastLineOfItem = new Map(reversible.map((line, i) => [line.stockMovement!.itemId, i]));
  const reversed: ReverseResult[] = [];
  for (const line of deliveryOrder.items) {
    if (!line.stockMovementId) continue;

    const sm = line.stockMovement;
    if (!sm || sm.isCancelled) {
      logger.warn(
        { doId, doNumber: deliveryOrder.doNumber, lineId: line.id, stockMovementId: line.stockMovementId },
        'DO cancel: linked stockMovement missing or already cancelled, skipping reversal',
      );
      continue;
    }

    reversed.push(await reverseMovement(tx, sm.id, {
      userId, trueUp: 'replay', sweepAtZero: true, intermediate: lastLineOfItem.get(sm.itemId) !== reversible.indexOf(line),
    }));
  }
  await lockNoteAccounts(tx, [doId], { trueUps: reversed.map((r) => r.sweep), accrualFrom: deliveryDay });
  await postReversalValueJournals(tx, reversed, { userId, documentLabel: `Surat Jalan ${deliveryOrder.doNumber}` });
  await voidNoteCostInTx(tx, doId, trail);
  await syncDeliveryBillingInTx(tx, [doId]);
  await refreshDeliveryAccrualInTx(tx, [doId], { fromDay: deliveryDay, byPerson: true, actorId: userId });

  // Surat Jalan Sementara yang tertaut ke DO ini kembali Terbuka
  await unlinkTemporaryNotesFromDoInTx(tx, doId);

  // Re-derive SO delivered_qty + status from the remaining active DO lines
  // (single source of truth — no fragile per-line decrement).
  if (deliveryOrder.salesOrderId) {
    await recomputeDeliveredQtyInTx(tx, deliveryOrder.salesOrderId);
  }

  logger.info({ doId, doNumber: deliveryOrder.doNumber }, 'Delivery order cancelled');

  return { id: deliveryOrder.id, status: 'Cancelled' };
}
