/**
 * Purchase return cancel (Retur Pembelian, E5-R15, plan step 7 §2.8). Takes back everything
 * services/purchaseReturnSubmit.ts wrote, in the caller's transaction:
 *   - locks in the purchase order (services/inventory/stockLocks.ts): 0 the Supplier credit Payment,
 *     1a the invoice, then the cancel claim on the return, 1b / 1c the STT header and lines of an
 *     STT return, 2 the items (reverseDocumentMovements); a credit applied or refunded meanwhile is
 *     seen here, and the application of that credit to the same invoice (payments, then
 *     purchase_invoices, routes/vendorDeposits.ts) waits instead of deadlocking;
 *   - refuses in a closed period (PERIOD_CLOSED) and while the credit is applied or refunded
 *     (releaseVendorCreditInTx: VENDOR_CREDIT_APPLIED / VENDOR_CREDIT_REFUNDED);
 *   - puts the goods back through the value ledger (trueUp 'replay', sweepAtZero): when goods of the
 *     item went out since, the value they took differently comes back as a true-up against COGS
 *     (postReversalValueJournals, SYSTEM_DOC), as a delivery note cancel does;
 *   - voids JV-<RB> in place;
 *   - an invoice return: the outstanding goes back up by the Hutang Usaha part, the credit Payment is
 *     released (depositBalance down) and the Supplier's outstanding is recounted;
 *   - an STT return: qty_returned_unbilled / accrual_returned go back down and the STT billing
 *     status is recounted, so the quantity can be billed again.
 * Called by POST /api/purchase/returns/:id/cancel (routes/purchaseReturns.ts, doc.cancel).
 */
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { assertPeriodOpen } from '../utils/periodGuard';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { cancelDocumentJournals } from '../utils/journalCancel';
import { claimCancel, cancelTrailData, type CancelTrail } from '../utils/cancelClaim';
import { logger } from '../lib/logger';
import { reverseDocumentMovements } from './inventory/inventoryLedger';
import { postReversalValueJournals } from './inventory/reversalValueJournal';
import { assertPartySideLocked } from './ledger/partySides';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { syncReceiptBillingInTx } from './purchaseBillingSync';
import { releaseVendorCreditInTx } from './vendorCredit';

type Tx = Prisma.TransactionClient;

/** Error code (400): the return is already cancelled. */
export const PURCHASE_RETURN_CANCELLED = 'PURCHASE_RETURN_CANCELLED';

/** Steps 0 and 1a: the credit Payment, then the invoice. The return's sources never change after submit. */
async function lockCreditThenInvoice(tx: Tx, returnId: string) {
  const head = await tx.purchaseReturn.findUnique({
    where: { id: returnId },
    select: { vendorDepositId: true, purchaseInvoiceId: true },
  });
  if (!head) throw new BusinessError('Retur Pembelian tidak ditemukan.');
  if (head.vendorDepositId) await tx.$queryRaw`SELECT id FROM payments WHERE id = ${head.vendorDepositId} FOR UPDATE`;
  if (head.purchaseInvoiceId) await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${head.purchaseInvoiceId} FOR UPDATE`;
}

/** Steps 1b and 1c for an STT return: its header, then the lines whose returned quantity goes down. */
async function lockReceiptLines(tx: Tx, goodsReceiptId: string, lineIds: readonly string[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM goods_receipts WHERE id = ${goodsReceiptId} FOR UPDATE`;
  const ids = [...new Set(lineIds)].sort();
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM goods_receipt_items WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

type ClaimedReturn = Prisma.PurchaseReturnGetPayload<{ include: { items: true; purchaseInvoice: { select: { status: true } } } }>;

/** The STT lines give back what the return took before billing; their billing status is recounted. */
async function restoreReceiptLines(tx: Tx, ret: ClaimedReturn): Promise<void> {
  for (const item of ret.items) {
    if (!item.goodsReceiptItemId) continue;
    await tx.goodsReceiptItem.update({
      where: { id: item.goodsReceiptItemId },
      data: {
        qtyReturnedUnbilled: { decrement: new Decimal(item.quantity.toString()).toFixed(3) },
        accrualReturned: { decrement: new Decimal(item.apAmount.toString()).toFixed(2) },
      },
    });
  }
  await syncReceiptBillingInTx(tx, [ret.goodsReceiptId!]);
}

/**
 * The invoice owes again what the return took off it, the credit goes (its Payment cancelled, the
 * deposit balance down) and the Supplier's outstanding is recounted. A cancelled invoice keeps 0
 * (an invoice with an active return cannot be cancelled, PI_HAS_ACTIVE_RETURNS).
 */
async function restoreInvoice(tx: Tx, ret: ClaimedReturn, trail?: CancelTrail): Promise<void> {
  const apReduced = new Decimal(ret.apReducedAmount.toString());
  if (apReduced.gt(0) && ret.purchaseInvoice?.status !== 'Cancelled') {
    await setPurchaseInvoiceOutstandingInTx(tx, ret.purchaseInvoiceId!, { delta: apReduced });
  }
  if (ret.vendorDepositId) await releaseVendorCreditInTx(tx, ret.vendorDepositId, trail);
  await assertPartySideLocked(tx, ret.partyId, 'PAYABLE');
  await recalcPartyOutstanding(tx, ret.partyId);
}

export async function cancelPurchaseReturnInTx(
  tx: Tx,
  returnId: string,
  userId: string,
  trail?: CancelTrail,
): Promise<{ id: string; returnNumber: string; status: 'Cancelled' }> {
  await lockCreditThenInvoice(tx, returnId);
  const ret = await tx.purchaseReturn.findUniqueOrThrow({
    where: { id: returnId },
    include: { items: true, purchaseInvoice: { select: { status: true } } },
  });
  if (ret.status === 'Cancelled') {
    throw new BusinessError(`Retur Pembelian ${ret.returnNumber} sudah dibatalkan.`, PURCHASE_RETURN_CANCELLED);
  }
  // First write; any rejection below rolls it back.
  await claimCancel(tx.purchaseReturn, ret.id, { status: 'Cancelled', cancelledAt: new Date(), ...cancelTrailData(trail) });
  await assertPeriodOpen(tx, { fiscalYearId: ret.fiscalYearId, date: ret.date }, 'retur');
  if (ret.goodsReceiptId) {
    await lockReceiptLines(tx, ret.goodsReceiptId, ret.items.flatMap((i) => (i.goodsReceiptItemId ? [i.goodsReceiptItemId] : [])));
  }

  // Step 2 inside reverseDocumentMovements; an Out coming back needs no stock check.
  const reversed = await reverseDocumentMovements(
    tx, { referenceType: 'PurchaseReturn', referenceId: ret.id }, { userId, trueUp: 'replay', sweepAtZero: true },
  );
  await postReversalValueJournals(tx, reversed, { userId, documentLabel: `Retur Pembelian ${ret.returnNumber}` });
  await cancelDocumentJournals(tx, [`JV-${ret.returnNumber}`], trail);

  if (ret.purchaseInvoiceId) await restoreInvoice(tx, ret, trail);
  else await restoreReceiptLines(tx, ret);

  logger.info({
    returnNumber: ret.returnNumber, apRestored: ret.apReducedAmount.toString(), creditReleased: ret.creditCreatedAmount.toString(),
    accrualRestored: ret.accrualReducedAmount.toString(), trueUps: reversed.filter((r) => r.sweep).length, userId,
  }, 'Purchase return cancelled');
  return { id: ret.id, returnNumber: ret.returnNumber, status: 'Cancelled' };
}
