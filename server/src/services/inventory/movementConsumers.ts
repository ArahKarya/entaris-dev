/**
 * Who consumes an inbound stock movement as its batch (sourceMovementId), plan §2.4: active stock
 * movements (manual Out, production inputs, TransferOut legs), the input lines of production runs
 * that are not cancelled, and the lines of posted stock transfers and sales invoices. A document
 * that consumes a batch points at that exact row, so the row cannot be cancelled or replaced while
 * the consumer stands: the consumer would point at a cancelled batch and the picker would offer its
 * quantity again. Used by the cancels of STT (goodsReceiptCancel.ts), transfers (stockTransfer.ts)
 * and production runs (production/productionPosting.ts, also on edit). Reads only.
 */
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export interface MovementConsumer {
  /** The consumed (inbound) movement. */
  movementId: string;
  /** The consuming document's number (the movement number when the movement has no document). */
  documentNumber: string;
}

/** Consumers listed per source; enough to name a few documents in a refusal. */
const DEFAULT_LIMIT = 5;

/**
 * Consumers of `movementIds`, at most `limit` per source, one entry per (movement, document).
 * Empty when nothing consumes them.
 */
export async function findMovementConsumers(
  tx: Tx,
  movementIds: readonly string[],
  opts: { limit?: number } = {},
): Promise<MovementConsumer[]> {
  if (movementIds.length === 0) return [];
  const ids = [...new Set(movementIds)];
  const take = opts.limit ?? DEFAULT_LIMIT;
  // One query at a time: the caller's interactive transaction runs them on one connection anyway.
  const movements = await tx.stockMovement.findMany({
    where: { sourceMovementId: { in: ids }, isCancelled: false },
    select: { sourceMovementId: true, movementNumber: true, referenceNumber: true },
    orderBy: { movementNumber: 'asc' },
    take,
  });
  const runLines = await tx.productionRunItem.findMany({
    where: { sourceMovementId: { in: ids }, productionRun: { isCancelled: false } },
    select: { sourceMovementId: true, productionRun: { select: { runNumber: true } } },
    take,
  });
  const transferLines = await tx.stockTransferItem.findMany({
    where: { sourceMovementId: { in: ids }, transfer: { status: 'Submitted' } },
    select: { sourceMovementId: true, transfer: { select: { transferNumber: true } } },
    take,
  });
  const invoiceLines = await tx.salesInvoiceItem.findMany({
    where: { sourceMovementId: { in: ids }, salesInvoice: { status: { notIn: ['Draft', 'Cancelled'] } } },
    select: { sourceMovementId: true, salesInvoice: { select: { invoiceNumber: true } } },
    take,
  });
  const found: MovementConsumer[] = [
    ...movements.map((m) => ({ movementId: m.sourceMovementId!, documentNumber: m.referenceNumber || m.movementNumber })),
    ...runLines.map((l) => ({ movementId: l.sourceMovementId!, documentNumber: l.productionRun.runNumber })),
    ...transferLines.map((l) => ({ movementId: l.sourceMovementId!, documentNumber: l.transfer.transferNumber })),
    ...invoiceLines.map((l) => ({ movementId: l.sourceMovementId!, documentNumber: l.salesInvoice.invoiceNumber })),
  ];
  const seen = new Set<string>();
  return found.filter((c) => {
    const key = `${c.movementId} ${c.documentNumber}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The consuming documents' numbers, once each, for a refusal message. */
export function consumerDocumentList(consumers: readonly MovementConsumer[]): string {
  return [...new Set(consumers.map((c) => c.documentNumber))].join(', ');
}
