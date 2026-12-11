import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { voidJournalInTx } from '../utils/journalCancel';
import { assertPeriodOpen } from '../utils/periodGuard';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { lockArThenSalesInvoiceInTx, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { assertStockAvailable, lockInventoryRows } from './inventory/stockLocks';
import { reverseDocumentMovements } from './inventory/inventoryLedger';
import { postReversalValueJournals } from './inventory/reversalValueJournal';
import type { NegativeStockBypass } from '../utils/negativeStockGate';
import { assertDepositCreditReleasableInTx, releaseDepositCreditInTx } from './depositCredit';

type Tx = Prisma.TransactionClient;

/** The checks the return cancel has always made on its credit (no change of behavior in PR-8.F2). */
const CUSTOMER_CREDIT_RELEASE = { side: 'CUSTOMER', checkRefunded: false, allowReleased: true } as const;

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
 *   - release the linked Customer credit (services/depositCredit.ts; blocked if already applied)
 *   - recompute party outstanding
 * Rejected with PERIOD_CLOSED when the return's fiscal year, or a journal's, is closed.
 * `trail` (who and why) is stored on the voided journals and the cancelled deposit.
 */
export async function cancelSalesReturnInTx(
  tx: Tx,
  returnId: string,
  trail?: CancelTrail,
  opts: NegativeStockBypass = {},
): Promise<{ id: string; status: 'Cancelled' }> {
  // AR row and invoice first, the order return submit and invoice cancel take (lock order in
  // services/inventory/stockLocks.ts): the journal voids below lock AR while this holds item rows.
  // The return's invoice never changes, so the plain read is safe.
  const head = await tx.salesReturn.findUnique({ where: { id: returnId }, select: { salesInvoiceId: true } });
  if (!head) throw new BusinessError('Retur tidak ditemukan.');
  await lockArThenSalesInvoiceInTx(tx, head.salesInvoiceId);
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

  // Block if the credit (customer deposit) it created has been applied. A refunded credit still
  // goes (checkRefunded false, plan step 8 §2.4) until PR-8.D4 changes that with its lock order;
  // so does a legacy credit already cancelled from the deposit menu (allowReleased).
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
  await postReversalValueJournals(tx, reversed, { userId, documentLabel: `Retur ${ret.returnNumber}` });

  // Reverse main + COGS journals.
  for (const jvNumber of [`JV-${ret.returnNumber}`, `JV-COGS-${ret.returnNumber}`]) {
    const journal = await tx.journalEntry.findUnique({ where: { entryNumber: jvNumber }, include: { items: true } });
    if (!journal || journal.status === 'Cancelled') continue;
    await voidJournalInTx(tx, journal, 'retur', trail);
  }

  // Restore invoice outstanding by the AR portion that was reduced. A Cancelled invoice keeps 0:
  // cancelling the return is how legacy data (invoice cancelled while a return was active) is fixed.
  const arReduced = Number(ret.arReducedAmount);
  if (arReduced > 0 && ret.salesInvoice.status !== 'Cancelled') {
    await setSalesInvoiceOutstandingInTx(tx, ret.salesInvoiceId, { delta: ret.arReducedAmount.toString() });
  }

  // Release the Customer credit (liability already reversed via main JE): its Payment cancelled,
  // the cached deposit balance down. Same place as before, so the lock order is unchanged.
  if (ret.customerDepositId) {
    await releaseDepositCreditInTx(tx, ret.customerDepositId, { ...CUSTOMER_CREDIT_RELEASE, trail });
  }

  await recalcPartyOutstanding(tx, ret.partyId);

  return { id: ret.id, status: 'Cancelled' };
}
