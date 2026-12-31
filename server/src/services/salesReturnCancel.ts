import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { voidJournalInTx } from '../utils/journalCancel';
import { assertPeriodOpen, businessDay } from '../utils/periodGuard';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { lockArThenSalesInvoiceInTx, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { assertStockAvailable, lockInventoryRows } from './inventory/stockLocks';
import { reverseDocumentMovements } from './inventory/inventoryLedger';
import { postReversalValueJournals } from './inventory/reversalValueJournal';
import type { NegativeStockBypass } from '../utils/negativeStockGate';
import { accrualLockIds } from './accrual/accrualLocks';
import { noteCostAccountIds } from './deliveryCost';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import { lockPostingAccounts } from './ledger/postingLocks';
import { assertDepositCreditReleasableInTx, releaseDepositCreditInTx } from './depositCredit';

type Tx = Prisma.TransactionClient;

/**
 * The return cancel refuses a credit that is applied, refunded or already cancelled (PR-8.D4, plan
 * step 8 §2.4: a refunded credit used to be released anyway, leaving the Customer deposit short by
 * the refund). A legacy credit cancelled from the deposit menu (before DEPOSIT_FROM_SALES_RETURN,
 * Oct 2026) already took its 2.1.2 amount off against opening equity; voiding the return journal
 * would take it off a second time, so such a return is fixed by a correcting journal or the
 * Customer's opening balance instead.
 */
const CUSTOMER_CREDIT_RELEASE = { side: 'CUSTOMER' } as const;

/**
 * Cancel a sales return + reverse every side-effect it created (mirror of
 * invoiceCancellation):
 *   - flip JV-RN (and JV-COGS-RN) to Cancelled, mark ALE rows cancelled,
 *     reverse account balances
 *   - take the In(s) it created back through the value ledger (quantity and value_delta, the
 *     amounts of the voided COGS reversal); rejected with STOCK_INSUFFICIENT when the return's
 *     warehouse no longer holds it (opts bypass); when goods of the item went out since, the value
 *     they took differently comes back as a true-up against COGS (E3-R8)
 *   - restore the original invoice's outstanding by arReducedAmount
 *   - release the linked Customer credit (services/depositCredit.ts; blocked if applied, refunded or
 *     already cancelled)
 *   - recompute party outstanding, and the billing state and accrual of the note of a return before billing
 * Rejected with PERIOD_CLOSED when the return's fiscal year, or a journal's, is closed.
 * `trail` (who and why) is stored on the voided journals and the cancelled deposit.
 */
export async function cancelSalesReturnInTx(
  tx: Tx,
  returnId: string,
  trail?: CancelTrail,
  opts: NegativeStockBypass = {},
): Promise<{ id: string; status: 'Cancelled' }> {
  // Its credit Payment first (step 0), then the AR row and invoice, the order return submit and
  // invoice cancel take (lock order in services/inventory/stockLocks.ts): a deposit apply of the
  // credit holds it before AR, so taking AR first could deadlock against it, and the journal voids
  // below lock AR while this holds item rows. The return's invoice and credit never change, so the
  // plain read is safe.
  const head = await tx.salesReturn.findUnique({ where: { id: returnId }, select: { salesInvoiceId: true, deliveryOrderId: true, customerDepositId: true } });
  if (!head) throw new BusinessError('Retur tidak ditemukan.');
  if (head.customerDepositId) await tx.$queryRaw`SELECT id FROM payments WHERE id = ${head.customerDepositId} FOR UPDATE`;
  if (head.salesInvoiceId) await lockArThenSalesInvoiceInTx(tx, head.salesInvoiceId);
  if (head.deliveryOrderId) await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ${head.deliveryOrderId} FOR UPDATE`;
  // Row lock: a second concurrent cancel waits here, then sees status Cancelled.
  await tx.$queryRaw`SELECT id FROM sales_returns WHERE id = ${returnId} FOR UPDATE`;
  const ret = await tx.salesReturn.findUnique({
    where: { id: returnId },
    include: { salesInvoice: true },
  });
  if (!ret) throw new BusinessError('Retur tidak ditemukan.');
  if (ret.status === 'Cancelled') throw new BusinessError('Retur sudah dibatalkan.');
  // First write; any rejection below rolls it back.
  await claimCancel(tx.salesReturn, ret.id, { status: 'Cancelled', cancelledAt: new Date() });
  await assertPeriodOpen(tx, { fiscalYearId: ret.fiscalYearId, date: ret.date }, 'retur');

  // Block if the credit (customer deposit) it created has been applied or refunded: cancel the
  // application or the refund first. Checked under the credit's lock, so neither can start meanwhile.
  if (ret.customerDepositId) {
    await assertDepositCreditReleasableInTx(tx, ret.customerDepositId, CUSTOMER_CREDIT_RELEASE);
  }

  // Lock the restocked items before the journals lock their accounts (lock order in
  // services/inventory/stockLocks.ts), then check that the return's warehouse still holds what it
  // received: goods already sold or used again cannot be taken back out. allowNegativeStock (the
  // route checked inventory.negative_stock) logs the shortage instead.
  const movements = await tx.stockMovement.findMany({
    where: { referenceType: 'SalesReturn', referenceId: ret.id, isCancelled: false },
  });
  await lockInventoryRows(tx, {
    itemIds: movements.map((sm) => sm.itemId),
    pairs: movements.flatMap((sm) => (sm.warehouseId ? [{ itemId: sm.itemId, warehouseId: sm.warehouseId }] : [])),
  });
  await assertStockAvailable(
    tx,
    movements.map((sm) => ({ itemId: sm.itemId, warehouseId: sm.warehouseId, quantity: sm.quantity.toString() })),
    {
      context: 'salesReturn.cancel',
      userId: trail?.cancelledById,
      allowNegative: opts.allowNegativeStock,
      reason: opts.negativeStockReason,
      reversal: true,
    },
  );

  const userId = trail?.cancelledById ?? ret.createdBy;
  const reversed = await reverseDocumentMovements(
    tx, { referenceType: 'SalesReturn', referenceId: ret.id }, { userId, trueUp: 'replay', sweepAtZero: true },
  );

  // Main and COGS journal. The accounts of both and of the true-ups are locked once, in id order.
  const journals = await tx.journalEntry.findMany({
    where: { entryNumber: { in: [`JV-${ret.returnNumber}`, `JV-COGS-${ret.returnNumber}`] }, status: { not: 'Cancelled' } },
    include: { items: true }, orderBy: { entryNumber: 'desc' },
  });
  const trueUps = reversed.flatMap((r) => r.sweep ?? []);
  await lockPostingAccounts(tx, {
    seriesDay: trueUps[0] && businessDay(trueUps[0].date),
    accountIds: [
      ...journals.flatMap((j) => j.items.map((l) => l.accountId)),
      ...(trueUps.length > 0 ? await noteCostAccountIds(tx, 'SALES', trueUps.map((r) => r.itemId)) : []),
      ...(ret.deliveryOrderId ? await accrualLockIds(tx, [ret.deliveryOrderId], businessDay(ret.date)) : []),
    ],
  });
  await postReversalValueJournals(tx, reversed, { userId, documentLabel: `Retur ${ret.returnNumber}` });
  for (const journal of journals) await voidJournalInTx(tx, journal, 'retur', trail);

  // The goods of a return before billing are open on their Surat Jalan again. Before the party row, which comes
  // after every account in the lock order.
  if (ret.deliveryOrderId) {
    await syncDeliveryBillingInTx(tx, [ret.deliveryOrderId]);
    await refreshDeliveryAccrualInTx(tx, [ret.deliveryOrderId], { fromDay: businessDay(ret.date), byPerson: true, actorId: userId });
  }

  // Restore invoice outstanding by the AR portion that was reduced. A Cancelled invoice keeps 0:
  // cancelling the return is how legacy data (invoice cancelled while a return was active) is fixed.
  const arReduced = Number(ret.arReducedAmount);
  if (arReduced > 0 && ret.salesInvoice && ret.salesInvoice.status !== 'Cancelled') {
    await setSalesInvoiceOutstandingInTx(tx, ret.salesInvoice.id, { delta: ret.arReducedAmount.toString() });
  }

  // Release the Customer credit (liability already reversed via main JE): its Payment cancelled,
  // the cached deposit balance down. Its row is already locked (step 0).
  if (ret.customerDepositId) {
    await releaseDepositCreditInTx(tx, ret.customerDepositId, { ...CUSTOMER_CREDIT_RELEASE, trail });
  }

  await recalcPartyOutstanding(tx, ret.partyId);

  return { id: ret.id, status: 'Cancelled' };
}
