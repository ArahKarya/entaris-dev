/**
 * What an invoice may bill from a Surat Jalan (E3-R13, E4-R4, plan step 8 §2.8, option A): every
 * note an invoice touches is billed whole on that one invoice. Each of its lines is on the invoice
 * once, with the same item, quantity, warehouse and unit; the note is the invoice's Customer's and
 * dated on or before the invoice; and each inventory line still has the active Out movement the
 * note itself posted, whose value is the line's COGS. `DeliveryOrder.invoiceId` keeps meaning
 * "billed", so its readers do not change.
 *
 * To bill part of a note, edit the note while it is not billed yet. Pure read: the caller holds the
 * row locks of the notes (salesInvoiceSubmit.ts takes them in id order before the invoice number).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessDayOf } from '../utils/businessDate';

type Tx = Prisma.TransactionClient;

/** A note touched by the invoice has lines the invoice does not bill (400). */
export const DELIVERY_BILLING_INCOMPLETE = 'DELIVERY_BILLING_INCOMPLETE';
/** An invoice line differs from its note line in item, quantity, warehouse or unit, or bills it twice (400). */
export const DELIVERY_BILLING_LINE_MISMATCH = 'DELIVERY_BILLING_LINE_MISMATCH';
/** The note belongs to another Customer (400). */
export const DELIVERY_BILLING_CUSTOMER_MISMATCH = 'DELIVERY_BILLING_CUSTOMER_MISMATCH';
/** The invoice is dated before the note (400). */
export const DELIVERY_BILLING_DATE_BEFORE_NOTE = 'DELIVERY_BILLING_DATE_BEFORE_NOTE';
/** An inventory line of the note has no active Out movement of the note itself (400). */
export const DELIVERY_BILLING_NO_MOVEMENT = 'DELIVERY_BILLING_NO_MOVEMENT';

export interface BilledDeliveryLine {
  deliveryOrderItemId: string;
  inventoryItemId: string | null;
  /** null: taken from the note line. */
  warehouseId: string | null;
  /** null: taken from the note line. */
  unit: string | null;
  quantity: Decimal.Value;
}

export interface DeliveryLineSource {
  /** The note line's warehouse and unit, which the invoice line stores. */
  warehouseId: string | null;
  unit: string;
  /** −value_delta of the note's Out movement: the COGS of the line (0 for a non-inventory line). */
  cogs: Decimal;
  /** cogs / quantity, 6 dp; null for a non-inventory line. */
  unitCostLoaded: Decimal | null;
}

export interface DeliveryCoverage {
  /** Keyed by delivery order line id. */
  lines: Map<string, DeliveryLineSource>;
  /** Every note the invoice bills, to be linked to it. */
  deliveryOrderIds: string[];
}

const sameUnit = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

interface MovementRef {
  isCancelled: boolean;
  referenceType: string | null;
  referenceId: string | null;
}

/** The movement is an active one the note itself posted (not one of an invoice it was made from). */
function isOwnActiveMovement(noteId: string, movement: MovementRef): boolean {
  return !movement.isCancelled && movement.referenceType === 'DeliveryOrder' && movement.referenceId === noteId;
}

/**
 * Whether an unbilled, Submitted note can be billed whole (`GET /delivery-orders/pending`): every
 * inventory line has the active Out movement the note itself posted, so its COGS is known. A
 * non-inventory line needs none (plan step 8 decision #7); a note without lines has nothing to bill. Status, Customer and date are the
 * caller's filter and the submit's check.
 */
export function isDeliveryOrderBillable(note: {
  id: string;
  items: ReadonlyArray<{ inventoryItemId: string | null; stockMovement: MovementRef | null }>;
}): boolean {
  return note.items.length > 0 && note.items.every((line) =>
    !line.inventoryItemId || (line.stockMovement !== null && isOwnActiveMovement(note.id, line.stockMovement)));
}

/**
 * Checks the billed lines against their notes and returns what each line takes from its note.
 * Throws BusinessError (400) on the first rule broken. Run under the notes' row locks.
 */
export async function assertDeliveryCoverageInTx(
  tx: Tx,
  input: { partyId: string; invoiceDate: Date; lines: readonly BilledDeliveryLine[] },
): Promise<DeliveryCoverage> {
  const billedIds = input.lines.map((l) => l.deliveryOrderItemId);
  const billedLines = await tx.deliveryOrderItem.findMany({
    where: { id: { in: billedIds } },
    select: { id: true, deliveryOrderId: true },
  });
  const noteOfLine = new Map(billedLines.map((l) => [l.id, l.deliveryOrderId]));
  // Read after the lock: an edit that replaced a note's lines while this waited removed them.
  for (const lineId of billedIds) {
    if (!noteOfLine.has(lineId)) throw new BusinessError(`Baris dari Surat Jalan tidak ditemukan (id=${lineId}).`);
  }
  const noteIds = [...new Set(billedLines.map((l) => l.deliveryOrderId))].sort();
  const notes = await tx.deliveryOrder.findMany({
    where: { id: { in: noteIds } },
    orderBy: { id: 'asc' },
    include: { items: { orderBy: { id: 'asc' }, include: { stockMovement: true } } },
  });
  const invoiceDay = businessDayOf(input.invoiceDate);
  const billedById = new Map<string, BilledDeliveryLine>();
  for (const line of input.lines) {
    if (billedById.has(line.deliveryOrderItemId)) {
      throw new BusinessError('Satu baris Surat Jalan ditagih dua kali di Invoice ini.', DELIVERY_BILLING_LINE_MISMATCH);
    }
    billedById.set(line.deliveryOrderItemId, line);
  }

  const lines = new Map<string, DeliveryLineSource>();
  for (const note of notes) {
    if (note.status === 'Cancelled') {
      throw new BusinessError(`Surat Jalan ${note.doNumber} sudah dibatalkan dan tidak bisa di-invoice.`);
    }
    if (note.invoiceId) throw new BusinessError(`Surat Jalan ${note.doNumber} sudah ada di invoice lain.`);
    if (note.partyId !== input.partyId) {
      throw new BusinessError(
        `Surat Jalan ${note.doNumber} milik Customer lain; Invoice hanya bisa menagih Surat Jalan Customer-nya sendiri.`,
        DELIVERY_BILLING_CUSTOMER_MISMATCH,
      );
    }
    const noteDay = businessDayOf(note.date);
    if (invoiceDay < noteDay) {
      throw new BusinessError(
        `Tanggal Invoice (${invoiceDay}) sebelum tanggal Surat Jalan ${note.doNumber} (${noteDay}).`,
        DELIVERY_BILLING_DATE_BEFORE_NOTE,
      );
    }
    const missing = note.items.filter((it) => !billedById.has(it.id));
    if (missing.length > 0) {
      throw new BusinessError(
        `Surat Jalan ${note.doNumber} harus ditagih utuh; baris yang belum dimuat: ${missing.map((it) => it.itemName).join(', ')}. ` +
        'Untuk menagih sebagian, ubah Surat Jalan dulu.',
        DELIVERY_BILLING_INCOMPLETE,
      );
    }
    for (const noteLine of note.items) {
      lines.set(noteLine.id, sourceOf(note, noteLine, billedById.get(noteLine.id)!));
    }
  }
  return { lines, deliveryOrderIds: noteIds };
}

type NoteWithLines = Prisma.DeliveryOrderGetPayload<{ include: { items: { include: { stockMovement: true } } } }>;

function sourceOf(note: NoteWithLines, noteLine: NoteWithLines['items'][number], billed: BilledDeliveryLine): DeliveryLineSource {
  const name = noteLine.itemName;
  const no = note.doNumber;
  if ((billed.inventoryItemId ?? null) !== (noteLine.inventoryItemId ?? null)) {
    throw new BusinessError(`Barang baris "${name}" di Invoice berbeda dari Surat Jalan ${no}.`, DELIVERY_BILLING_LINE_MISMATCH);
  }
  if (!new Decimal(billed.quantity).eq(noteLine.quantity.toString())) {
    throw new BusinessError(
      `Qty baris "${name}" di Invoice (${new Decimal(billed.quantity).toString()}) berbeda dari Surat Jalan ${no} (${noteLine.quantity.toString()}). Untuk menagih qty lain, ubah Surat Jalan dulu.`,
      DELIVERY_BILLING_LINE_MISMATCH,
    );
  }
  if (billed.warehouseId && billed.warehouseId !== noteLine.warehouseId) {
    throw new BusinessError(`Gudang baris "${name}" di Invoice berbeda dari Surat Jalan ${no}.`, DELIVERY_BILLING_LINE_MISMATCH);
  }
  if (billed.unit && !sameUnit(billed.unit, noteLine.unit)) {
    throw new BusinessError(`Satuan baris "${name}" di Invoice berbeda dari Surat Jalan ${no}.`, DELIVERY_BILLING_LINE_MISMATCH);
  }

  if (!noteLine.inventoryItemId) {
    return { warehouseId: noteLine.warehouseId, unit: noteLine.unit, cogs: new Decimal(0), unitCostLoaded: null };
  }
  const movement = noteLine.stockMovement;
  if (!movement || !isOwnActiveMovement(note.id, movement)) {
    throw new BusinessError(
      `Baris "${noteLine.itemName}" di Surat Jalan ${note.doNumber} tidak punya pergerakan stok keluar aktif dari Surat Jalan itu, jadi HPP-nya tidak diketahui.`,
      DELIVERY_BILLING_NO_MOVEMENT,
    );
  }
  const cogs = new Decimal(movement.valueDelta.toString()).negated();
  const quantity = new Decimal(noteLine.quantity.toString());
  const unitCostLoaded = quantity.isZero() ? new Decimal(0) : cogs.div(quantity).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  return { warehouseId: noteLine.warehouseId, unit: noteLine.unit, cogs, unitCostLoaded };
}
