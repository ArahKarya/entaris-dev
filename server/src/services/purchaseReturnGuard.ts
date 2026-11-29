/**
 * Cross-document guard of purchase returns (E5-R15, plan step 7 §2.8, owner decision #19): a
 * purchase invoice with a return that is not cancelled cannot be cancelled or price-revised. The
 * return's DR Hutang Usaha, its Supplier credit and the lowered outstanding would otherwise stand
 * for an invoice that no longer exists (a debit balance on the Supplier's payable) or be valued
 * against a price the return was not posted at. Returns are never cancelled automatically.
 * The caller holds the invoice row (lock order 1a, services/inventory/stockLocks.ts); a return
 * submit locks it first too, so whichever comes second sees the other committed.
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code (400): the purchase invoice has a purchase return that is not cancelled. */
export const PI_HAS_ACTIVE_RETURNS = 'PI_HAS_ACTIVE_RETURNS';

/** RB numbers of the invoice's returns that are not cancelled, oldest first. */
export async function activePurchaseReturnNumbers(tx: Tx, invoiceId: string): Promise<string[]> {
  const rows = await tx.purchaseReturn.findMany({
    where: { purchaseInvoiceId: invoiceId, status: { not: 'Cancelled' } },
    select: { returnNumber: true },
    orderBy: { returnNumber: 'asc' },
  });
  return rows.map((r) => r.returnNumber);
}

/** Refuses (PI_HAS_ACTIVE_RETURNS) to cancel or revise an invoice while `returnNumbers` is not empty. */
export function assertNoActivePurchaseReturns(
  invoice: { invoiceNumber: string },
  returnNumbers: readonly string[],
  action: 'cancel' | 'revise',
): void {
  if (returnNumbers.length === 0) return;
  const list = returnNumbers.join(', ');
  throw new BusinessError(
    action === 'cancel'
      ? `Invoice ${invoice.invoiceNumber} memiliki Retur Pembelian aktif (${list}). Batalkan retur terlebih dahulu.`
      : `Invoice ${invoice.invoiceNumber} memiliki Retur Pembelian aktif (${list}), jadi harganya tidak bisa direvisi. Batalkan retur terlebih dahulu.`,
    PI_HAS_ACTIVE_RETURNS,
  );
}
