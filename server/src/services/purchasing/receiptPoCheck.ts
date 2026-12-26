/**
 * An STT against its PO lines (E5-R9): the line must be for the PO line's item (or a PO line without
 * one, owner decision #4) and in its unit (no unit conversion, owner decision #5), and the STT may not
 * bring a PO line past its ordered quantity plus the receipt tolerance (purchaseTolerance.ts, owner
 * decision #1) unless a holder of approval.bypass gives a reason (owner decision #6). The checks are
 * pure; the caller locks the PO lines first (purchaseOrderLocks.ts) so qtyReceived is current.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { sameUnit } from './poPricing';
import { receiptQtyLimit } from './purchaseTolerance';

type Tx = Prisma.TransactionClient;
/** number | string | Prisma.Decimal (anything with a numeric toString). */
type Num = number | string | { toString(): string };

/** Error code (400): the STT takes a PO line past its ordered quantity (plus tolerance). */
export const GR_OVER_RECEIPT = 'GR_OVER_RECEIPT';
/** Error code (403): a reason to receive past the PO from a role without approval.bypass. */
export const GR_OVER_RECEIPT_FORBIDDEN = 'GR_OVER_RECEIPT_FORBIDDEN';
/** Error code (400): the STT line is for another item than its PO line. */
export const GR_PO_ITEM_MISMATCH = 'GR_PO_ITEM_MISMATCH';
/** Error code (400): the STT line is in another unit than its PO line, or the PO line itself is not in the stock unit. */
export const GR_PO_UNIT_MISMATCH = 'GR_PO_UNIT_MISMATCH';
/** Error code (400): a line of an STT against a PO that resolves to no PO line (an item outside the PO). */
export const GR_PO_LINE_REQUIRED = 'GR_PO_LINE_REQUIRED';

/** audit_trail action of a receipt past the PO accepted with a reason, one row per PO line. */
export const GR_OVER_RECEIPT_AUDIT_ACTION = 'GR_OVER_RECEIPT_BYPASS';
/** audit_trail action of an STT line received on a PO line without an inventory item (owner decision #4). */
export const GR_PO_LINE_WITHOUT_ITEM_AUDIT_ACTION = 'GR_PO_LINE_WITHOUT_ITEM';

export interface ReceiptPoLine {
  itemName: string;
  unit: string;
  inventoryItemId: string | null;
  quantity: Num;
  qtyReceived: Num;
}

export interface ReceiptLineRef {
  itemName: string;
  unit: string;
  inventoryItemId: string;
  quantity: Num;
  purchaseOrderItemId?: string | null;
}

/** One PO line this STT takes past its limit. */
export interface ReceiptOverage {
  purchaseOrderItemId: string;
  itemName: string;
  unit: string;
  ordered: Decimal;
  receivedBefore: Decimal;
  /** Σ qty of the STT lines on this PO line. */
  incoming: Decimal;
  /** receiptQtyLimit(ordered). */
  limit: Decimal;
  /** What the STT could still take: max(limit − receivedBefore, 0). */
  remaining: Decimal;
  /** receivedBefore + incoming − limit. */
  excess: Decimal;
}

const dec = (v: Num) => new Decimal(v.toString());

/** The PO of the line and the stock unit of the received item, for the unit check. */
export interface ReceiptPoUnitRef {
  poNumber: string;
  stockUnit?: string;
}

/**
 * Throws when the STT line is for another item than its PO line, or in another unit. A PO line that is
 * itself not in the stock unit (an older PO) can be received in no unit, so its message names the PO
 * and the way out instead of asking for one unit and then the other.
 */
export function assertReceiptLineMatchesPo(line: ReceiptLineRef, poLine: ReceiptPoLine, po: ReceiptPoUnitRef): void {
  if (poLine.inventoryItemId && poLine.inventoryItemId !== line.inventoryItemId) {
    throw new BusinessError(
      `Baris STT '${line.itemName}' terhubung ke baris PO untuk barang lain ('${poLine.itemName}'). ` +
        'Pilih baris PO yang sesuai atau ubah PO.',
      GR_PO_ITEM_MISMATCH,
    );
  }
  if (po.stockUnit && !sameUnit(poLine.unit, po.stockUnit)) {
    throw new BusinessError(
      `PO ${po.poNumber} memakai satuan ${poLine.unit} untuk '${line.itemName}', padahal stoknya dalam ${po.stockUnit}. ` +
        'Stok tidak dikonversi otomatis. Bila PO ini belum punya STT, ubah PO ke satuan stok. ' +
        'Bila sudah, tutup PO ini lalu buat PO baru dengan satuan stok untuk sisanya.',
      GR_PO_UNIT_MISMATCH,
    );
  }
  if (!sameUnit(line.unit, poLine.unit)) {
    throw new BusinessError(
      `Satuan baris STT '${line.itemName}' (${line.unit}) berbeda dengan satuan baris PO (${poLine.unit}). ` +
        'Pakai satuan PO dan sesuaikan jumlahnya; sistem tidak mengonversi satuan.',
      GR_PO_UNIT_MISMATCH,
    );
  }
}

/**
 * Throws when a line of an STT against a PO has no PO line: an item outside the PO, or one only a PO
 * line without an item could take (those are never auto-linked). Without a PO line it would have no
 * quantity cap and no audit row, so goods past the PO would come in unchecked (owner decisions #1, #6).
 */
export function assertReceiptLineOnPo(line: ReceiptLineRef, poNumber: string): void {
  if (line.purchaseOrderItemId) return;
  throw new BusinessError(
    `Baris STT '${line.itemName}' tidak terhubung ke baris PO ${poNumber}. Pilih baris PO untuk baris ini, ` +
      'tambahkan barang ke PO, atau catat barang di luar PO dengan STT terpisah tanpa PO.',
    GR_PO_LINE_REQUIRED,
  );
}

/**
 * The PO lines this STT takes past receiptQtyLimit(ordered), lines of one PO line summed, in the order
 * the PO lines first appear on the STT. Lines without a PO-line link are left out.
 */
export function receiptOverages(lines: readonly ReceiptLineRef[], poLines: ReadonlyMap<string, ReceiptPoLine>): ReceiptOverage[] {
  const incoming = new Map<string, Decimal>();
  for (const l of lines) {
    if (!l.purchaseOrderItemId) continue;
    incoming.set(l.purchaseOrderItemId, (incoming.get(l.purchaseOrderItemId) ?? new Decimal(0)).plus(dec(l.quantity)));
  }
  const overages: ReceiptOverage[] = [];
  for (const [id, qty] of incoming) {
    const po = poLines.get(id);
    if (!po) continue;
    const ordered = dec(po.quantity);
    const receivedBefore = dec(po.qtyReceived);
    const limit = receiptQtyLimit(ordered);
    const after = receivedBefore.plus(qty);
    if (after.lte(limit)) continue;
    overages.push({
      purchaseOrderItemId: id, itemName: po.itemName, unit: po.unit, ordered, receivedBefore, incoming: qty, limit,
      remaining: Decimal.max(limit.minus(receivedBefore), 0), excess: after.minus(limit),
    });
  }
  return overages;
}

/** 400 GR_OVER_RECEIPT naming the remaining quantity of the first PO line over its limit. */
export function overReceiptError(o: ReceiptOverage, poNumber: string): BusinessError {
  return new BusinessError(
    `Qty STT untuk '${o.itemName}' melebihi sisa PO ${poNumber}: dipesan ${o.ordered.toString()} ${o.unit}, ` +
      `sudah diterima ${o.receivedBefore.toString()}, sisa ${o.remaining.toString()}, STT ini ${o.incoming.toString()}. ` +
      'Ubah PO, atau minta pemegang hak Lewati antrian persetujuan menerima dengan alasan.',
    GR_OVER_RECEIPT,
  );
}

/** The audit rows of an STT against its PO: one per PO line accepted past its limit, one per line on a PO line without an item. */
export async function writeReceiptPoAudit(
  tx: Tx,
  input: {
    userId: string;
    goodsReceiptId: string;
    sttNumber: string;
    poNumber: string;
    overages: readonly ReceiptOverage[];
    reason: string | null;
    withoutItem: readonly { purchaseOrderItemId: string; inventoryItemId: string; itemName: string }[];
  },
): Promise<void> {
  const doc = { goodsReceiptId: input.goodsReceiptId, sttNumber: input.sttNumber, poNumber: input.poNumber };
  for (const o of input.overages) {
    await tx.auditLog.create({
      data: {
        userId: input.userId,
        action: GR_OVER_RECEIPT_AUDIT_ACTION,
        entityType: 'PurchaseOrderItem',
        entityId: o.purchaseOrderItemId,
        oldValues: { qtyReceived: o.receivedBefore.toString() },
        newValues: {
          ...doc, reason: input.reason, ordered: o.ordered.toString(), limit: o.limit.toString(),
          remaining: o.remaining.toString(), incoming: o.incoming.toString(), excess: o.excess.toString(),
        },
      },
    });
  }
  for (const l of input.withoutItem) {
    await tx.auditLog.create({
      data: {
        userId: input.userId,
        action: GR_PO_LINE_WITHOUT_ITEM_AUDIT_ACTION,
        entityType: 'PurchaseOrderItem',
        entityId: l.purchaseOrderItemId,
        newValues: { ...doc, inventoryItemId: l.inventoryItemId, itemName: l.itemName },
      },
    });
  }
}
