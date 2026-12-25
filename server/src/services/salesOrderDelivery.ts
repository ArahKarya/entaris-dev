import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code: a line's Sales Order link is not a line of the note's Sales Order, or of another item. */
export const DELIVERY_ORDER_SO_LINE_INVALID = 'DO_SO_LINE_INVALID';
/** Error code: a line has no Sales Order link and its Sales Order has more than one line of the item. */
export const DELIVERY_ORDER_SO_LINE_AMBIGUOUS = 'DO_SO_LINE_AMBIGUOUS';

/** A delivery note line as far as its Sales Order link goes. */
export interface SoLinkLine {
  inventoryItemId?: string | null;
  itemName: string;
  salesOrderItemId?: string | null;
}

/**
 * The Sales Order line each note line is linked to, in line order (E4-R14). An explicit
 * `salesOrderItemId` must be a line of the note's Sales Order with the same item. A line without
 * one is linked only when the Sales Order has exactly one line of its item; two or more are refused
 * instead of guessing (S-43: a guess counted both rice lines on the first SO line). A line of an
 * item the Sales Order does not have, or without an item, stays unlinked. A note without a Sales
 * Order takes no links.
 *
 * `currentLines` are the lines the edited note holds now. When one of them holds the item without a
 * link (a legacy note whose lines lost it under the old relink), the edit modal has no link to send
 * back and no line picker, so the refusal points to cancel and re-create. In every other case the
 * note itself is sound: the caller sends the link, or the line goes on another note.
 */
export async function resolveSoLinksInTx(
  tx: Tx,
  salesOrderId: string | null,
  lines: readonly SoLinkLine[],
  currentLines: readonly Pick<SoLinkLine, 'inventoryItemId' | 'salesOrderItemId'>[] = [],
): Promise<(string | null)[]> {
  if (!salesOrderId) {
    const linked = lines.find((l) => l.salesOrderItemId);
    if (linked) {
      throw new BusinessError(
        `Baris '${linked.itemName}' tidak bisa ditautkan ke baris Sales Order karena surat jalan ini tidak berasal dari Sales Order.`,
        DELIVERY_ORDER_SO_LINE_INVALID,
      );
    }
    return lines.map(() => null);
  }
  const soItems = await tx.salesOrderItem.findMany({
    where: { salesOrderId },
    select: { id: true, inventoryItemId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return lines.map((line) => {
    const itemId = line.inventoryItemId ?? null;
    if (line.salesOrderItemId) {
      const soItem = soItems.find((s) => s.id === line.salesOrderItemId);
      if (!soItem) {
        throw new BusinessError(
          `Baris Sales Order untuk '${line.itemName}' bukan milik Sales Order surat jalan ini.`,
          DELIVERY_ORDER_SO_LINE_INVALID,
        );
      }
      if (soItem.inventoryItemId !== itemId) {
        throw new BusinessError(
          `Barang baris '${line.itemName}' tidak sama dengan barang baris Sales Order yang dipilih.`,
          DELIVERY_ORDER_SO_LINE_INVALID,
        );
      }
      return soItem.id;
    }
    if (!itemId) return null;
    const candidates = soItems.filter((s) => s.inventoryItemId === itemId);
    if (candidates.length > 1) {
      const linkLost = currentLines.some((l) => l.inventoryItemId === itemId && !l.salesOrderItemId);
      throw new BusinessError(
        linkLost
          ? `Sales Order punya ${candidates.length} baris barang '${line.itemName}' dan baris surat jalan ini belum tertaut ke salah satunya. Batalkan surat jalan ini lalu buat ulang dari Sales Order.`
          : `Sales Order punya ${candidates.length} baris barang '${line.itemName}'. Pilih baris Sales Order untuk baris surat jalan ini, atau buat surat jalan lain dari Sales Order.`,
        DELIVERY_ORDER_SO_LINE_AMBIGUOUS,
      );
    }
    return candidates[0]?.id ?? null;
  });
}

/**
 * Recompute each SO item's `deliveredQty` as the sum of its non-cancelled DO lines (over-delivery
 * allowed), then re-derive the SO status. Increment/decrement bookkeeping leaks when DO lines are
 * linked outside generate-do or recreated on edit. Cancelled/Draft SOs only get deliveredQty refreshed.
 */
export async function recomputeDeliveredQtyInTx(tx: Tx, soId: string): Promise<void> {
  const so = await tx.salesOrder.findUnique({
    where: { id: soId },
    include: { items: true },
  });
  if (!so) return;

  for (const item of so.items) {
    const agg = await tx.deliveryOrderItem.aggregate({
      _sum: { quantity: true },
      where: {
        salesOrderItemId: item.id,
        deliveryOrder: { status: { not: 'Cancelled' } },
      },
    });
    const delivered = agg._sum.quantity ?? new Decimal(0);
    if (!new Decimal(delivered.toString()).equals(new Decimal(item.deliveredQty.toString()))) {
      await tx.salesOrderItem.update({
        where: { id: item.id },
        data: { deliveredQty: delivered },
      });
    }
  }

  if (so.status === 'Cancelled' || so.status === 'Draft') return;

  const items = await tx.salesOrderItem.findMany({ where: { salesOrderId: soId } });
  const allFully = items.every((it) =>
    new Decimal(it.deliveredQty.toString()).gte(new Decimal(it.quantity.toString())),
  );
  const anyDelivered = items.some((it) =>
    new Decimal(it.deliveredQty.toString()).gt(0),
  );
  const newStatus = allFully ? 'FullyDelivered' : anyDelivered ? 'PartiallyDelivered' : 'Submitted';
  if (newStatus !== so.status) {
    await tx.salesOrder.update({ where: { id: soId }, data: { status: newStatus } });
  }
}
