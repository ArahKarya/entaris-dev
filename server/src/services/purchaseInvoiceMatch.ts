/**
 * Hard rules of matching a purchase invoice to its goods receipts (E5-R11, plan §2.3), with no
 * override: a line billed from an STT line takes the STT's item, warehouse and unit (a different
 * value sent is refused, an empty one is filled), and the invoiced quantity, rounded to the 3
 * decimals the invoice line stores, stays within what the STT line has not been billed for yet. The same check runs when a purchase invoice is posted, queued for
 * approval and resubmitted, so an approver never receives a payload that is bound to fail. The
 * soft rules (price above the PO, over-billing a PO line across invoices) come with 7.8b.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { effectiveQuantity } from './purchaseInvoiceCalc';

type Db = Prisma.TransactionClient;

/** Error code (400): a line from an STT names another item, warehouse or unit than the STT line. */
export const PI_LINE_STT_MISMATCH = 'PI_LINE_STT_MISMATCH';
/** Error code (400): the invoiced quantity of an STT line exceeds its unbilled remainder. */
export const PI_QTY_OVER_RECEIPT = 'PI_QTY_OVER_RECEIPT';

/** The invoice-line fields the hard rules read; the create payload and its schema both fit. */
export interface MatchableLine {
  itemName: string;
  inventoryItemId?: string | null;
  warehouseId?: string | null;
  quantity: number;
  unit?: string | null;
  timbanganDiterima?: number | null;
  goodsReceiptItemId?: string | null;
}

/** Scale of purchase_invoice_items.quantity (Decimal(15,3)): the quantity the rules compare is the one stored. */
const PI_QTY_DECIMALS = 3;

/** An STT line as the hard rules need it. `billedQty` = Σ quantity of its lines on active invoices. */
export interface ReceiptLineForMatch {
  id: string;
  sttNumber: string;
  itemName: string;
  inventoryItemId: string;
  warehouseId: string;
  warehouseName: string;
  quantity: Decimal;
  unit: string;
  billedQty: Decimal;
}

export interface MatchOutcome<L extends MatchableLine> {
  /** The invoice lines with item, warehouse and unit taken from their STT line (new objects). */
  lines: L[];
}

/**
 * Lines linked to an STT line get its item, warehouse and unit; unlinked lines are returned as they
 * are. A linked line that names another item, warehouse or unit (case and spaces ignored), or an STT
 * line that does not exist, throws PI_LINE_STT_MISMATCH: the quantity rule compares in the STT unit,
 * so a line in another unit (11 ton against 10.000 kg) is not converted. Pure: the input lines are
 * not changed.
 */
export function resolveLinkedLines<L extends MatchableLine>(
  lines: readonly L[],
  receiptLines: ReadonlyMap<string, ReceiptLineForMatch>,
): L[] {
  return lines.map((line) => {
    if (!line.goodsReceiptItemId) return line;
    const stt = receiptLines.get(line.goodsReceiptItemId);
    if (!stt) {
      throw new BusinessError(`Baris STT untuk "${line.itemName}" tidak ditemukan.`, PI_LINE_STT_MISMATCH);
    }
    if (line.inventoryItemId && line.inventoryItemId !== stt.inventoryItemId) {
      throw new BusinessError(
        `Barang baris invoice dari STT ${stt.sttNumber} harus ${stt.itemName}, sesuai STT.`,
        PI_LINE_STT_MISMATCH,
      );
    }
    if (line.warehouseId && line.warehouseId !== stt.warehouseId) {
      throw new BusinessError(
        `Gudang baris invoice dari STT ${stt.sttNumber} harus ${stt.warehouseName}, sesuai STT.`,
        PI_LINE_STT_MISMATCH,
      );
    }
    const unit = line.unit?.trim();
    if (unit && unit.toLowerCase() !== stt.unit.trim().toLowerCase()) {
      throw new BusinessError(
        `Satuan baris invoice dari STT ${stt.sttNumber} harus ${stt.unit}, sesuai STT.`,
        PI_LINE_STT_MISMATCH,
      );
    }
    return { ...line, inventoryItemId: stt.inventoryItemId, warehouseId: stt.warehouseId, unit: stt.unit };
  });
}

/** What an STT line can still be billed for: quantity − Σ quantity of its lines on active invoices. */
export function unbilledQtyOf(receiptLine: Pick<ReceiptLineForMatch, 'quantity' | 'billedQty'>): Decimal {
  return receiptLine.quantity.minus(receiptLine.billedQty);
}

/** Throws PI_QTY_OVER_RECEIPT when the invoiced quantity of an STT line (all its lines together) exceeds its remainder. */
export function assertWithinUnbilled(
  lines: readonly MatchableLine[],
  receiptLines: ReadonlyMap<string, ReceiptLineForMatch>,
): void {
  const invoiced = new Map<string, Decimal>();
  for (const line of lines) {
    if (!line.goodsReceiptItemId) continue;
    // Rounded like the stored line: 10000.1 - 0.3 from the form is 9999.800000000001, stored 9999.800.
    const qty = effectiveQuantity(line).toDecimalPlaces(PI_QTY_DECIMALS, Decimal.ROUND_HALF_UP);
    invoiced.set(line.goodsReceiptItemId, (invoiced.get(line.goodsReceiptItemId) ?? new Decimal(0)).plus(qty));
  }
  for (const [id, qty] of invoiced) {
    const stt = receiptLines.get(id);
    if (!stt) continue; // resolveLinkedLines already refused it
    const unbilled = Decimal.max(unbilledQtyOf(stt), 0);
    if (qty.gt(unbilled)) {
      throw new BusinessError(
        `Qty invoice ${qty.toString()} untuk ${stt.itemName} dari STT ${stt.sttNumber} melebihi sisa yang belum ditagih (${unbilled.toString()} ${stt.unit}).`,
        PI_QTY_OVER_RECEIPT,
      );
    }
  }
}

/** Loads the STT lines the invoice lines link to, with the quantity already on active invoices. */
export async function loadReceiptLinesForMatch(db: Db, ids: readonly string[]): Promise<Map<string, ReceiptLineForMatch>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const [rows, billed] = await Promise.all([
    db.goodsReceiptItem.findMany({
      where: { id: { in: unique } },
      select: {
        id: true, itemName: true, inventoryItemId: true, warehouseId: true, quantity: true, unit: true,
        goodsReceipt: { select: { sttNumber: true } },
        warehouse: { select: { name: true } },
      },
    }),
    db.purchaseInvoiceItem.groupBy({
      by: ['goodsReceiptItemId'],
      where: { goodsReceiptItemId: { in: unique }, purchaseInvoice: { status: { not: 'Cancelled' } } },
      _sum: { quantity: true },
    }),
  ]);
  const billedById = new Map(billed.map((b) => [b.goodsReceiptItemId, new Decimal(b._sum.quantity?.toString() ?? 0)]));
  return new Map(rows.map((r) => [r.id, {
    id: r.id,
    sttNumber: r.goodsReceipt.sttNumber,
    itemName: r.itemName,
    inventoryItemId: r.inventoryItemId,
    warehouseId: r.warehouseId,
    warehouseName: r.warehouse.name,
    quantity: new Decimal(r.quantity.toString()),
    unit: r.unit,
    billedQty: billedById.get(r.id) ?? new Decimal(0),
  }]));
}

/**
 * The hard rules on an invoice payload: resolves item and warehouse of the STT-linked lines and
 * checks their quantities. Call it after the STT headers are locked when posting; the queue and
 * resubmit routes call it in a read transaction. Throws PI_LINE_STT_MISMATCH / PI_QTY_OVER_RECEIPT.
 */
export async function assertLinkedLinesMatch<L extends MatchableLine>(
  db: Db,
  body: { items: readonly L[] },
): Promise<MatchOutcome<L>> {
  const ids = body.items.map((l) => l.goodsReceiptItemId).filter((id): id is string => !!id);
  if (ids.length === 0) return { lines: [...body.items] };
  const receiptLines = await loadReceiptLinesForMatch(db, ids);
  const lines = resolveLinkedLines(body.items, receiptLines);
  assertWithinUnbilled(lines, receiptLines);
  return { lines };
}
