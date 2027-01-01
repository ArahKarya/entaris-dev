import { reverseCogsSettlementsByTrigger, closeCogsBackfillForSalesInvoice } from './cogsBackfillReverse';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { systemAccounts } from './systemAccounts';
import { cancelDocumentJournals, voidJournalInTx } from '../utils/journalCancel';
import { assertPeriodOpen } from '../utils/periodGuard';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { lockArThenSalesInvoiceInTx } from './salesInvoiceStatus';
import { assertNoActiveArAdjustment, INVOICE_HAS_AR_ADJUSTMENT } from './arAdjustment';
import { assertStockAvailable, lockInventoryRows } from './inventory/stockLocks';
import { REVERSAL_NEEDS_TRUE_UP, reverseDocumentMovements } from './inventory/inventoryLedger';
import { postReversalValueJournals } from './inventory/reversalValueJournal';
import { findDocumentJournals } from './ledger/cancelJournals';
import { lockPostingAccounts } from './ledger/postingLocks';
import { businessDay } from '../utils/periodGuard';
import { ensureNoteCostInTx, noteCostAccountIds, openCostDay, releaseInvoiceCostInTx } from './deliveryCost';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { deliveryDays } from './deliveryDays';
import { accrualLockIds } from './accrual/accrualLocks';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import { purchaseRevisionPrefix } from './ledger/journalSource';
import type { NegativeStockBypass } from '../utils/negativeStockGate';
import { syncReceiptBillingInTx } from './purchaseBillingSync';
import { cancelLandedAllocations, externalLandedReceiptIds } from './purchaseLandedCost';
import { activePurchaseReturnNumbers, assertNoActivePurchaseReturns } from './purchaseReturnGuard';
import { unlinkTemporaryNotesFromDoInTx } from './temporaryDeliveryNote';
import { recomputeDeliveredQtyInTx } from './salesOrderDelivery';
import { assertNoRevisionCreditInTx } from './purchaseRevisionCredit';
import { assertNoRegisteredAssets } from './assets/assetPurchaseInvoice';
import { assertNoUpgradeHold } from './purchaseUpgradeHold';

type Tx = Prisma.TransactionClient;

/**
 * reference_type of the rows a purchase invoice owns: its legacy receipts and the Revaluation rows of
 * its landed-cost delta ('PurchaseInvoice'), of its price revisions ('PurchaseRevision', PR-6.4c3)
 * and of a cross-Supplier landed-cost voucher ('PurchaseLandedCost', PR-7.11b). The cancel reverses
 * all of them in one pass, newest first.
 */
const PURCHASE_INVOICE_ROW_TYPES = ['PurchaseInvoice', 'PurchaseRevision', 'PurchaseLandedCost'] as const;

/**
 * The row types that can carry the landed-cost delta of the invoice journal (JV-<no>, marked
 * LANDED_LINE_MARKERS): the submit's and a voucher's. A revision journal carries no marker, so its
 * rows never back that delta.
 */
const LANDED_ROW_TYPES = ['PurchaseInvoice', 'PurchaseLandedCost'] as const;

/** Description markers of the inventory lines a purchase invoice journals for its landed-cost delta. */
const LANDED_LINE_MARKERS = ['adj-landed ', 'Persediaan adj. landed cost'];

/**
 * A purchase invoice from before the value ledger that was also revised has no Revaluation row for
 * its landed-cost delta (the migration left that delta in the valuation baseline), yet its journal
 * carries the inventory line. Voiding the journal would move the GL alone, so the cancel is refused
 * and the accountant corrects it by a journal. The same holds when an active landed-cost allocation
 * row (purchase_landed_cost_allocations, E5-R14) names a Revaluation that is no longer an active row
 * of this invoice. An allocation without Revaluation (stock took none of it, all to 5.11) needs none.
 */
async function assertLandedCostBacked(tx: Tx, invoice: { id: string; invoiceNumber: string }): Promise<void> {
  const journals = await findDocumentJournals(tx, `JV-${invoice.invoiceNumber}`);
  const carriesLanded = journals.some((j) => j.items.some((line) => LANDED_LINE_MARKERS.some((m) => line.description?.includes(m))));
  const allocated = await tx.purchaseLandedCostAllocation.findMany({
    where: { purchaseInvoiceId: invoice.id, isCancelled: false, stockMovementId: { not: null } },
    select: { stockMovementId: true },
  });
  const movementIds = [...new Set(allocated.map((a) => a.stockMovementId!))];
  const rowsBacked = !carriesLanded || (await tx.stockMovement.count({
    where: { referenceType: { in: [...LANDED_ROW_TYPES] }, referenceId: invoice.id, movementType: 'Revaluation' },
  })) > 0;
  const allocationsBacked = movementIds.length === 0 || (await tx.stockMovement.count({
    where: {
      id: { in: movementIds }, referenceType: { in: [...PURCHASE_INVOICE_ROW_TYPES] }, referenceId: invoice.id,
      movementType: 'Revaluation', isCancelled: false,
    },
  })) === movementIds.length;
  if (rowsBacked && allocationsBacked) return;
  throw new BusinessError(
    `Invoice ${invoice.invoiceNumber} berisi selisih landed cost dari sebelum buku nilai persediaan, jadi tidak dapat dibatalkan otomatis. `
      + 'Minta akuntan membuat jurnal koreksi.',
    REVERSAL_NEEDS_TRUE_UP,
    409,
  );
}

/**
 * Error code (409): the purchase invoice still has a price revision journal from before the value
 * ledger (no source key) that is not cancelled. Its delta is in the valuation baseline, not in a
 * Revaluation row, so cancelling would leave that journal moving Persediaan and Hutang for an
 * invoice that no longer exists (owner decision step 7 #15).
 */
export const PI_LEGACY_REVISION_ACTIVE = 'PI_LEGACY_REVISION_ACTIVE';

/**
 * The narration prefixes the revision code has written for an invoice: 'Revisi harga <no> (' (the
 * current reviseJournalNarration, also on keyed revisions) and 'Revisi harga <no> —' (before the
 * value ledger). Both stop after the number, so PI-…-0004 never matches PI-…-00041.
 */
const revisionNarrationPrefixes = (invoiceNumber: string): string[] =>
  [`Revisi harga ${invoiceNumber} (`, `Revisi harga ${invoiceNumber} —`];

/** Refuses (PI_LEGACY_REVISION_ACTIVE) while an unkeyed revision journal of the invoice is active. */
async function assertNoLegacyRevisionActive(tx: Tx, invoice: { invoiceNumber: string }): Promise<void> {
  const legacy = await tx.journalEntry.findMany({
    where: {
      sourceKey: null,
      reversedById: null,
      status: { notIn: ['Cancelled', 'Draft'] },
      OR: revisionNarrationPrefixes(invoice.invoiceNumber).map((prefix) => ({ narration: { startsWith: prefix } })),
    },
    select: { entryNumber: true },
    orderBy: { entryNumber: 'asc' },
  });
  if (legacy.length === 0) return;
  throw new BusinessError(
    `Invoice ${invoice.invoiceNumber} masih punya jurnal revisi harga lama (${legacy.map((j) => j.entryNumber).join(', ')}) `
      + 'dari sebelum buku nilai persediaan, jadi tidak dapat dibatalkan otomatis. Minta akuntan membuat jurnal koreksi.',
    PI_LEGACY_REVISION_ACTIVE,
    409,
  );
}

/** Error code: a sales invoice with a return that is not cancelled cannot be cancelled. */
export const INVOICE_HAS_ACTIVE_RETURNS = 'INVOICE_HAS_ACTIVE_RETURNS';

/**
 * Cancel a sales invoice: cancel its JE, COGS JE and their -suffixed satellites (balances reversed per JE item account, so
 * per-item COGS sub-accounts are restored), reverse its own stock movements through the value
 * ledger (quantity and value; when goods of the item went out after them, a true-up against COGS,
 * E3-R8; delivery-order movements stay with the note, which can be billed again, while a note
 * made from the invoice is cancelled with it), recompute party outstanding. The cost of a note stays on
 * the note; an invoice from before step 12 posted it itself, so each of its notes gets its own cost
 * journal here (repostNoteCosts). Rejected with PERIOD_CLOSED when the invoice's fiscal year, or that of any journal
 * it voids, is closed, and then with INVOICE_HAS_ACTIVE_RETURNS while a return is not cancelled.
 * `trail` (who and why) is stored on the voided journals. Caller owns the transaction.
 */
export async function cancelSalesInvoiceInTx(
  tx: Tx,
  invoiceId: string,
  trail?: CancelTrail,
): Promise<{ id: string; status: 'Cancelled' }> {
  // AR row, then the invoice row: the order a return submit and payment submit take, so a cancel
  // racing either waits for it instead of deadlocking when its journals reverse AR.
  await lockArThenSalesInvoiceInTx(tx, invoiceId);
  const invoice = await tx.salesInvoice.findUnique({
    where: { id: invoiceId },
    include: { customer: true },
  });
  if (!invoice) throw new BusinessError('Invoice tidak ditemukan.');
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan.');
  // First write; any rejection below rolls it back.
  await claimCancel(tx.salesInvoice, invoice.id, { status: 'Cancelled', outstanding: 0, cancelledAt: new Date() });
  // Read under the AR -> invoice locks a close remainder takes too. Voiding the invoice journal under
  // an active adjustment would leave its AR credit behind (AR GL below the subledger, E4-R15).
  await assertNoActiveArAdjustment(tx, invoice, INVOICE_HAS_AR_ADJUSTMENT);
  // Counted under the row locks: a return being submitted holds them (submitSalesReturnInTx takes
  // the same ones), so this cancel waits for it and the count sees it.
  const activeReturns = await tx.salesReturn.count({
    where: { salesInvoiceId: invoice.id, status: { not: 'Cancelled' } },
  });
  // Invoice Rp 0 (sumbangan) otomatis Paid tanpa pembayaran → tetap boleh dibatalkan. A fully
  // returned invoice is Paid too; it gets the "cancel the returns first" answer below instead.
  if (invoice.status === 'Paid' && Number(invoice.grandTotal) !== 0 && activeReturns === 0) {
    throw new BusinessError('Invoice sudah lunas, tidak bisa dibatalkan.');
  }
  // A closed year stays as reported; the correction is a manual journal in the open period.
  await assertPeriodOpen(tx, { fiscalYearId: invoice.fiscalYearId, date: invoice.date }, 'invoice');
  // Cancelling under an active return would leave its AR credit, stock-in and customer credit
  // standing for an invoice that no longer exists. Returns are never cancelled automatically.
  if (activeReturns > 0) {
    throw new BusinessError(
      `Invoice memiliki retur aktif (${activeReturns}). Batalkan retur terlebih dahulu.`,
      INVOICE_HAS_ACTIVE_RETURNS,
    );
  }

  if ((await netSettledByPayments(tx, 'SalesInvoice', invoice.id)).gt(0)) {
    throw new BusinessError('Invoice memiliki pembayaran teralokasi. Batalkan pembayaran terlebih dahulu.');
  }

  const activeDepositApps = await tx.customerDepositApplication.count({
    where: { salesInvoiceId: invoice.id, isCancelled: false },
  });
  if (activeDepositApps > 0) {
    throw new BusinessError('Invoice memiliki alokasi uang muka customer aktif. Batalkan alokasi terlebih dahulu.');
  }

  // The delivery notes this invoice bills are documents too: lock them (id order) before the
  // items, as their own edit and cancel do; they are released below.
  const noteIds = await lockInvoiceNotes(tx, invoice.id);

  // Only direct-sale movements are reversed; from-DO movements belong to the DO and stay valid.
  // Their items are locked before the journals lock accounts other than AR (lock order in
  // services/inventory/stockLocks.ts; the AR row above is the document lock of this cancel). An
  // Out reversal puts stock back and needs no check.
  const stockMovements = await tx.stockMovement.findMany({
    where: { referenceType: 'SalesInvoice', referenceId: invoice.id, isCancelled: false },
  });
  // The items of its COGS backfill queue too (a from-DO invoice owns no rows of them): closing the
  // queue reverses their settlement rows after the journals below have locked accounts.
  const queueItems = await tx.cogsBackfillQueue.findMany({
    where: { salesInvoiceId: invoice.id, status: { not: 'Cancelled' } },
    select: { inventoryItemId: true },
  });
  await lockInventoryRows(tx, {
    itemIds: [...stockMovements.map((sm) => sm.itemId), ...queueItems.map((q) => q.inventoryItemId)],
    pairs: stockMovements.flatMap((sm) => (sm.warehouseId ? [{ itemId: sm.itemId, warehouseId: sm.warehouseId }] : [])),
  });

  // The COGS journal voided below credited inventory with the value these rows took out of the
  // book. Reversed (and any true-up journalled) before the voids lock more accounts (lock order).
  const userId = trail?.cancelledById ?? invoice.createdBy;
  const reversed = await reverseDocumentMovements(
    tx, { referenceType: 'SalesInvoice', referenceId: invoice.id }, { userId, trueUp: 'replay', sweepAtZero: true },
  );
  const costJournals = await findDocumentJournals(tx, `JV-COGS-${invoice.invoiceNumber}`);
  await lockCancelAccounts(tx, {
    journals: [...await findDocumentJournals(tx, `JV-${invoice.invoiceNumber}`), ...costJournals], trueUps: reversed.flatMap((r) => r.sweep ?? []), noteIds, day: businessDay(invoice.date),
  });
  await postReversalValueJournals(tx, reversed, { userId, documentLabel: `Invoice ${invoice.invoiceNumber}` });

  const withoutCost = await releaseInvoiceCostInTx(tx, invoice.id, trail);
  // Revenue/AR journal, COGS journal and every satellite of either (JV-<no>-CORR, -CORR-PPN,
  // -CORR-QTY-n, -WAPU, -RATE-FIX, …). Satellites left active would keep moving AR, revenue, PPh
  // and PPN for an invoice that no longer exists.
  await cancelDocumentJournals(tx, [`JV-${invoice.invoiceNumber}`, `JV-COGS-${invoice.invoiceNumber}`], trail);

  // Deferred COGS of this invoice is void with it: close its backfill queue and reverse its
  // auto-settle JVs, otherwise later stock-ins keep moving inventory value into HPP.
  await closeCogsBackfillForSalesInvoice(tx, invoice.id, trail);

  await settleBilledDeliveryOrdersInTx(tx, invoice.id, noteIds);
  await repostNoteCosts(tx, withoutCost, { fallbackDay: businessDay(costJournals[0]?.date ?? invoice.date), actorId: userId });
  await syncDeliveryBillingInTx(tx, noteIds);
  await refreshDeliveryAccrualInTx(tx, noteIds, { fromDay: businessDay(invoice.date), byPerson: true, actorId: userId });

  await recalcPartyOutstanding(tx, invoice.partyId);

  return { id: invoice.id, status: 'Cancelled' };
}

/** Locks the notes the invoice bills, found through its lines and the display link, and returns their ids in id order. */
async function lockInvoiceNotes(tx: Tx, invoiceId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM delivery_orders
     WHERE invoice_id = ${invoiceId}
        OR id IN (SELECT l.delivery_order_id FROM delivery_order_items l JOIN sales_invoice_items s ON s.delivery_order_item_id = l.id
                   WHERE s.sales_invoice_id = ${invoiceId})
     ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}

/** Every account the cancel posts to or voids, locked once before the first journal (services/inventory/stockLocks.ts). */
async function lockCancelAccounts(
  tx: Tx, input: { journals: readonly { items: readonly { accountId: string }[] }[]; trueUps: readonly { itemId: string; date: Date }[]; noteIds: readonly string[]; day: string },
): Promise<void> {
  const billedByOld = await tx.deliveryOrderItem.findMany({
    where: { deliveryOrderId: { in: [...input.noteIds] }, deliveryOrder: { costPostedBy: 'INVOICE' } }, select: { inventoryItemId: true },
  });
  const itemIds = [...input.trueUps.map((r) => r.itemId), ...billedByOld.flatMap((l) => l.inventoryItemId ?? [])];
  await lockPostingAccounts(tx, {
    seriesDay: input.trueUps[0] && businessDay(input.trueUps[0].date),
    accountIds: [
      ...input.journals.flatMap((j) => j.items.map((l) => l.accountId)),
      ...(itemIds.length > 0 ? await noteCostAccountIds(tx, 'SALES', itemIds) : []),
      ...(input.noteIds.length > 0 ? await accrualLockIds(tx, input.noteIds, input.day) : []),
    ],
  });
}

/**
 * Posts the cost an old invoice carried on its notes: on the delivery day, or the first open day after it in
 * that year. When the year takes nothing any more, on the date of the voided journal, whose period is open:
 * the cancel is never refused for this reason (plan step 12 section 1.2 rule 5).
 */
async function repostNoteCosts(tx: Tx, noteIds: readonly string[], { fallbackDay, actorId }: { fallbackDay: string; actorId: string }): Promise<void> {
  const days = await deliveryDays(tx, noteIds);
  for (const id of noteIds) {
    await ensureNoteCostInTx(tx, id, { by: 'NOTE', actorId, day: (await openCostDay(tx, days.get(id)!)) ?? fallbackDay });
  }
}

/**
 * The delivery notes of a cancelled sales invoice (locked by the caller). A note made afterwards
 * from the invoice (`/from-invoice`, services/deliveryOrderFromInvoice.ts) moved no stock of its
 * own: its lines point at the invoice's Out movements, which the cancel has just reversed, or at
 * none when the invoice qty was revised after the movement. Billed again it would post no COGS for
 * goods that are back in stock, so it is cancelled with the invoice and keeps its links (S-30),
 * and its Surat Jalan Sementara are Open again as on the note's own cancel. Only its status
 * changes, with no stock or journal, so a note in a locked period is cancelled too (plan step 8
 * decision #8). Every other note keeps its stock and cost, and what this invoice billed of it can be billed
 * again (syncDeliveryBillingInTx). Every invoice line outside the cancelled notes drops its link; the lines
 * themselves are kept for the audit trail.
 */
async function settleBilledDeliveryOrdersInTx(tx: Tx, invoiceId: string, noteIds: readonly string[]): Promise<void> {
  const notes = await tx.deliveryOrder.findMany({
    where: { id: { in: [...noteIds] } },
    select: {
      id: true, salesOrderId: true, status: true,
      items: { select: { inventoryItemId: true, stockMovement: { select: { referenceType: true, referenceId: true } } } },
    },
  });
  const movedStock = new Set((await tx.stockMovement.findMany({
    where: { referenceType: 'DeliveryOrder', referenceId: { in: notes.map((n) => n.id) }, isCancelled: false },
    select: { referenceId: true },
  })).map((sm) => sm.referenceId));
  const fromInvoiceNotes = notes.filter((n) =>
    n.items.some((l) => l.stockMovement?.referenceType === 'SalesInvoice' && l.stockMovement.referenceId === invoiceId)
    || (n.items.some((l) => l.inventoryItemId) && !movedStock.has(n.id)));
  const fromInvoice = fromInvoiceNotes.map((n) => n.id);
  for (const note of fromInvoiceNotes.filter((n) => n.status !== 'Cancelled')) {
    await tx.deliveryOrder.update({ where: { id: note.id }, data: { status: 'Cancelled', cancelledAt: new Date() } });
    await unlinkTemporaryNotesFromDoInTx(tx, note.id);
    if (note.salesOrderId) await recomputeDeliveredQtyInTx(tx, note.salesOrderId);
  }
  await tx.salesInvoiceItem.updateMany({
    where: {
      salesInvoiceId: invoiceId,
      deliveryOrderItemId: { not: null },
      NOT: { deliveryOrderItem: { deliveryOrderId: { in: fromInvoice } } },
    },
    data: { deliveryOrderItemId: null },
  });
}

/**
 * Mirror of cancelSalesInvoiceInTx for purchase invoices. The invoice's own rows are reversed through
 * the value ledger: a legacy PI-owned receipt (quantity and value back out; a warehouse that no
 * longer holds the goods is rejected with STOCK_INSUFFICIENT unless opts allows negative stock), and
 * a Revaluation row that carries the invoice's landed-cost delta ('PurchaseInvoice', posted at
 * submit or by the value-ledger backfill) or a price revision ('PurchaseRevision') on an STT
 * receipt, taken back by its value_delta while the voided journal (JV-<no>, or the revision journal
 * keyed sourceKeys.purchaseRevision) reverses the same amount in inventory. When goods of the item
 * went out since its value entered the book, the value they took differently comes back as a
 * true-up against COGS, and value left at zero stock is swept to COGS (E3-R8). An invoice with an
 * active price revision journal from before the value ledger (no source key) is refused with
 * PI_LEGACY_REVISION_ACTIVE (409): the accountant corrects it by a journal; one with a purchase
 * return that is not cancelled with PI_HAS_ACTIVE_RETURNS (services/purchaseReturnGuard.ts), and one a
 * fixed asset is registered from with PI_LINE_HAS_FIXED_ASSET (services/assets/assetPurchaseInvoice.ts). The STTs it bills
 * keep their link on the invoice lines (history); their qty_invoiced, billing status and display
 * link are recounted without this invoice (E5-R12), so what it covered can be billed again. Its
 * price revision records (purchase_invoice_revisions) are marked Cancelled, and so are its landed-cost
 * allocation rows (purchase_landed_cost_allocations).
 */
export async function cancelPurchaseInvoiceInTx(
  tx: Tx,
  invoiceId: string,
  trail?: CancelTrail,
  opts: NegativeStockBypass = {},
): Promise<{ id: string; status: 'Cancelled' }> {
  const invoice = await tx.purchaseInvoice.findUnique({
    where: { id: invoiceId },
    include: { supplier: true },
  });
  if (!invoice) throw new BusinessError('Invoice tidak ditemukan.');
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan.');
  await assertNoUpgradeHold(tx, invoice.id, 'cancel');
  // First write; any rejection below rolls it back.
  await claimCancel(tx.purchaseInvoice, invoice.id, { status: 'Cancelled', outstanding: 0, cancelledAt: new Date() });
  // The claim holds the invoice row (1a), which a return submit locks first too.
  const activeReturns = await activePurchaseReturnNumbers(tx, invoice.id);
  // A Supplier credit from a downward price revision (PR-8.P9) stands on the invoice's settlement:
  // its payments and deposit applications go first, which releases it.
  await assertNoRevisionCreditInTx(tx, invoice);
  // A Rp 0 invoice is Paid without any payment (one status rule with sales, purchaseInvoiceStatus.ts;
  // e.g. revised down to 0), so it can still be cancelled; the settlement checks below still apply.
  // A fully returned invoice is Paid too; it gets the "cancel the returns first" answer below instead.
  if (invoice.status === 'Paid' && Number(invoice.grandTotal) !== 0 && activeReturns.length === 0) {
    throw new BusinessError('Invoice sudah lunas, tidak bisa dibatalkan.');
  }
  // Also covers the legacy branch below that reverses balances without a journal.
  await assertPeriodOpen(tx, { fiscalYearId: invoice.fiscalYearId, date: invoice.date }, 'invoice');
  assertNoActivePurchaseReturns(invoice, activeReturns, 'cancel');
  await assertNoRegisteredAssets(tx, invoice);

  if ((await netSettledByPayments(tx, 'PurchaseInvoice', invoice.id)).gt(0)) {
    throw new BusinessError('Invoice memiliki pembayaran teralokasi. Batalkan pembayaran terlebih dahulu.');
  }

  const activeDepositApps = await tx.vendorDepositApplication.count({
    where: { purchaseInvoiceId: invoice.id, isCancelled: false },
  });
  if (activeDepositApps > 0) {
    throw new BusinessError('Invoice memiliki alokasi uang muka aktif. Batalkan alokasi terlebih dahulu.');
  }

  // Steps 1b and 1c of the purchase lock order (inventory/stockLocks.ts), after the invoice claim and
  // before the items: the STTs this invoice bills and the lines whose qty_invoiced goes down, so a
  // submit billing the same lines waits and then reads the remainder given back.
  const billedLines = await tx.purchaseInvoiceItem.findMany({
    where: { purchaseInvoiceId: invoice.id, goodsReceiptItemId: { not: null } },
    select: { goodsReceiptItemId: true, goodsReceiptItem: { select: { goodsReceiptId: true } } },
  });
  const receiptLineIds = billedLines.map((l) => l.goodsReceiptItemId!);
  // An STT whose display link names this invoice is recounted too, lines linked or not.
  const linkedHeaders = await tx.goodsReceipt.findMany({ where: { invoiceId: invoice.id }, select: { id: true } });
  const receiptIds = [...new Set([...billedLines.map((l) => l.goodsReceiptItem!.goodsReceiptId), ...linkedHeaders.map((g) => g.id)])];
  // The other Suppliers' STTs its landed cost reaches (PR-7.11b) are locked with them, by id.
  const headerIds = [...new Set([...receiptIds, ...(await externalLandedReceiptIds(tx, invoice.id))])];
  if (headerIds.length > 0) {
    await tx.$queryRaw`SELECT id FROM goods_receipts WHERE id IN (${Prisma.join(headerIds)}) ORDER BY id FOR UPDATE`;
  }
  if (receiptLineIds.length > 0) {
    await tx.$queryRaw`SELECT id FROM goods_receipt_items WHERE id IN (${Prisma.join(receiptLineIds)}) ORDER BY id FOR UPDATE`;
  }

  // Only PI-owned rows (standalone/legacy lines, price-delta Revaluations) are reversed; STT-linked
  // stock belongs to the STT.
  // Lock their items before the journals lock accounts, then check that each warehouse still holds
  // what the invoice brought in. allowNegativeStock (the route checked inventory.negative_stock)
  // logs the shortage instead.
  const stockMovements = await tx.stockMovement.findMany({
    where: { referenceType: { in: [...PURCHASE_INVOICE_ROW_TYPES] }, referenceId: invoice.id, isCancelled: false },
  });
  await lockInventoryRows(tx, {
    itemIds: stockMovements.map((sm) => sm.itemId),
    pairs: stockMovements.flatMap((sm) => (sm.warehouseId ? [{ itemId: sm.itemId, warehouseId: sm.warehouseId }] : [])),
  });
  // A Revaluation row moves no quantity.
  const receipts = stockMovements.filter((sm) => sm.movementType !== 'Revaluation');
  await assertStockAvailable(
    tx,
    receipts.map((sm) => ({ itemId: sm.itemId, warehouseId: sm.warehouseId, quantity: sm.quantity.toString() })),
    {
      context: 'purchaseInvoice.cancel',
      userId: trail?.cancelledById,
      allowNegative: opts.allowNegativeStock,
      reason: opts.negativeStockReason,
      reversal: true,
    },
  );

  await assertLandedCostBacked(tx, invoice);
  await assertNoLegacyRevisionActive(tx, invoice);

  // Both types in one pass, newest first: a revision was posted on the book the landed cost left.
  // Reversed (and any true-up journalled) before the voids below lock accounts (lock order).
  const userId = trail?.cancelledById ?? invoice.createdBy;
  const reversed = await reverseDocumentMovements(
    tx, { referenceType: PURCHASE_INVOICE_ROW_TYPES, referenceId: invoice.id }, { userId, trueUp: 'replay', sweepAtZero: true },
  );
  await postReversalValueJournals(tx, reversed, { userId, documentLabel: `Invoice ${invoice.invoiceNumber}` });

  // Main AP journal plus satellites (JV-<no>-CORR, -CORR-2, …).
  const jvNumber = `JV-${invoice.invoiceNumber}`;
  const mainExisted = await tx.journalEntry.count({ where: { entryNumber: jvNumber } });
  await cancelDocumentJournals(tx, [jvNumber], trail);
  // Price revisions on the value ledger carry a key (their 'PurchaseRevision' rows were reversed
  // above). An older revision journal has none: an active one refused the cancel above.
  const revisionJournals = await tx.journalEntry.findMany({
    where: { status: { not: 'Cancelled' }, sourceKey: { startsWith: purchaseRevisionPrefix(invoice.id) } },
    include: { items: true },
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
  for (const journal of revisionJournals) await voidJournalInTx(tx, journal, 'jurnal', trail);
  // Every revision record goes with the invoice (E5-R13): keyed ones were reversed above, an older
  // one could only get here once its journal was voided or reversed (PI_LEGACY_REVISION_ACTIVE).
  await tx.purchaseInvoiceRevision.updateMany({
    where: { purchaseInvoiceId: invoice.id, status: 'Active' },
    data: { status: 'Cancelled', cancelledAt: new Date() },
  });
  // Its landed-cost allocation rows went back with the Revaluation rows above (E5-R14): marked only.
  await cancelLandedAllocations(tx, invoice.id);
  if (mainExisted === 0) {
    // Legacy fallback for invoices created before per-item JE rows existed.
    const apAccount = await systemAccounts.getAccount('AP');
    const inventoryAccount = await systemAccounts.getAccount('INVENTORY');
    await updateAccountBalance(tx, inventoryAccount.id, 0, invoice.grandTotal);
    await updateAccountBalance(tx, apAccount.id, invoice.grandTotal, 0);
  }

  await recalcPartyOutstanding(tx, invoice.partyId);

  await reverseCogsSettlementsByTrigger(tx, 'PurchaseInvoice', invoice.id, trail);

  // Give the covered quantity back to the STTs (their items and stock movements stay untouched); the
  // voided journal already put the reversed accrual back on ACCRUED_PAYABLE. The line links stay.
  await syncReceiptBillingInTx(tx, receiptIds);

  return { id: invoice.id, status: 'Cancelled' };
}

/**
 * What payments still settle on an invoice: its active allocation rows, a refund's negative rows
 * included (plan step 8 §2.6). A payment that was cancelled marked its rows, and one refunded in
 * full nets to zero; neither keeps the invoice from being cancelled. Any net above zero does, even
 * one cent: the payment cancel and the refund reverse every positive net onto the invoice, and a
 * cancelled invoice cannot take it back.
 */
async function netSettledByPayments(tx: Prisma.TransactionClient, invoiceType: 'SalesInvoice' | 'PurchaseInvoice', invoiceId: string): Promise<Prisma.Decimal> {
  const sum = await tx.paymentAllocation.aggregate({
    where: { invoiceType, invoiceId, isCancelled: false },
    _sum: { allocatedAmount: true },
  });
  return new Prisma.Decimal(sum._sum.allocatedAmount ?? 0);
}
