/**
 * Row locks of a Purchase Order, step 1d of the purchase lock order (inventory/stockLocks.ts): the
 * header first, then its lines in id order, always before any item row (lockInventoryRows).
 */
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Locks the PO header FOR UPDATE. Every path that reads the PO's status or replaces its lines (STT
 * submit, PO cancel / close / edit) takes it first, so a receipt and a cancel or close of the same PO
 * run one after the other and the second sees what the first committed.
 */
export async function lockPurchaseOrder(tx: Tx, purchaseOrderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${purchaseOrderId} FOR UPDATE`;
}

/** Locks PO lines FOR UPDATE in id order (two receipts of one line then count its qtyReceived one after the other). */
export async function lockPurchaseOrderLines(tx: Tx, lineIds: readonly string[]): Promise<void> {
  const ids = [...new Set(lineIds)].sort();
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM purchase_order_items WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
}
