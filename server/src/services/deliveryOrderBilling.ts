/**
 * What an invoice may bill from a Surat Jalan (rule 28, plan step 12 section 1.3): per note line at most
 * what is left of it, after other invoices, returns before billing and a closed rest. A line may be billed
 * by several invoices, once on each, with the note line's item, warehouse and unit. The note is the invoice's
 * Customer's and dated on or before the invoice, and an inventory line still has the active Out movement the
 * note itself posted. The invoice posts no cost: the note did (services/deliveryCost.ts).
 *
 * Pure read: the caller holds the row locks of the notes (salesInvoiceSubmit.ts takes AR, then the notes in
 * id order, before the invoice number).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessDayOf } from '../utils/businessDate';

type Tx = Prisma.TransactionClient;

/** An invoice line bills more than what is left of its note line (400). */
export const DELIVERY_BILLING_OVER_REST = 'DELIVERY_BILLING_OVER_REST';
/** The note is not a sale, or delivers nothing any more (400). */
export const DELIVERY_BILLING_NOT_BILLABLE = 'DELIVERY_BILLING_NOT_BILLABLE';
/** The rest of a note an old Invoice billed in part: its cost has no decision yet (400). */
export const DELIVERY_BILLING_OLD_REST = 'DELIVERY_BILLING_OLD_REST';
/** An invoice line differs from its note line in item, warehouse or unit, or bills it twice (400). */
export const DELIVERY_BILLING_LINE_MISMATCH = 'DELIVERY_BILLING_LINE_MISMATCH';
/** The note belongs to another Customer (400). */
export const DELIVERY_BILLING_CUSTOMER_MISMATCH = 'DELIVERY_BILLING_CUSTOMER_MISMATCH';
/** The invoice is dated before the note (400). */
export const DELIVERY_BILLING_DATE_BEFORE_NOTE = 'DELIVERY_BILLING_DATE_BEFORE_NOTE';
/** An inventory line of the note has no active Out movement of the note itself (400). */
export const DELIVERY_BILLING_NO_MOVEMENT = 'DELIVERY_BILLING_NO_MOVEMENT';
/** Not thrown since a note is billed per line; kept while the text of the tool si_create names it (step 12, lane L14 removes both). */
export const DELIVERY_BILLING_INCOMPLETE = 'DELIVERY_BILLING_INCOMPLETE';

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
  /** −value_delta of the note's Out movement / its quantity, 6 dp, for margins; null for a non-inventory line. */
  unitCostLoaded: Decimal | null;
}

export interface DeliveryCoverage {
  /** Keyed by delivery order line id. */
  lines: Map<string, DeliveryLineSource>;
  /** Every note the invoice bills from, in id order. */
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

export interface BillableNoteLine {
  inventoryItemId: string | null;
  quantity: Prisma.Decimal;
  qtyInvoiced: Prisma.Decimal;
  qtyReturnedUnbilled: Prisma.Decimal;
  qtyClosed: Prisma.Decimal;
  stockMovement: MovementRef | null;
}

/** What is left of a note line to bill. */
export const openQuantity = (line: Pick<BillableNoteLine, 'quantity' | 'qtyInvoiced' | 'qtyReturnedUnbilled' | 'qtyClosed'>): Decimal =>
  new Decimal(line.quantity.toString()).minus(line.qtyInvoiced.toString()).minus(line.qtyReturnedUnbilled.toString()).minus(line.qtyClosed.toString());

type BillableNote = { id: string; billingStatus: string; costPostedBy: string | null; cogsJournalId: string | null };

/** The rest of a note whose cost an old Invoice posted for its own lines waits for the owner's decision. */
const isUndecidedRest = (note: BillableNote): boolean => note.costPostedBy === 'INVOICE' && note.cogsJournalId === null;

/**
 * Whether a Submitted note has something an invoice may bill now (`GET /delivery-orders/pending`): a line
 * with a rest and, for goods, the active Out movement the note itself posted. Status, Customer and date are
 * the caller's filter and the submit's check.
 */
export function isDeliveryOrderBillable(note: BillableNote & { items: readonly BillableNoteLine[] }): boolean {
  if ((note.billingStatus !== 'Unbilled' && note.billingStatus !== 'Partial') || isUndecidedRest(note)) return false;
  const open = note.items.filter((line) => openQuantity(line).gt(0));
  return open.length > 0 && open.every((line) =>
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
      throw new BusinessError(`Surat Jalan ${note.doNumber} sudah dibatalkan dan tidak bisa ditagih.`);
    }
    assertBillable(note);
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
    for (const noteLine of note.items) {
      const billed = billedById.get(noteLine.id);
      if (billed) lines.set(noteLine.id, sourceOf(note, noteLine, billed));
    }
  }
  return { lines, deliveryOrderIds: noteIds };
}

type NoteWithLines = Prisma.DeliveryOrderGetPayload<{ include: { items: { include: { stockMovement: true } } } }>;

/** Refuses a note that is no sale or released, and a rest from before step 12 without a decision. */
export function assertBillable(
  note: BillableNote & { doNumber: string; items: readonly Pick<BillableNoteLine, 'quantity' | 'qtyInvoiced' | 'qtyReturnedUnbilled' | 'qtyClosed'>[] },
): void {
  if (note.billingStatus === 'NotBillable') {
    throw new BusinessError(`Surat Jalan ${note.doNumber} tidak bisa ditagih: bukan penjualan, atau barangnya sudah kembali ke stok.`, DELIVERY_BILLING_NOT_BILLABLE);
  }
  if (isUndecidedRest(note) && note.items.some((l) => openQuantity(l).gt(0))) {
    throw new BusinessError(
      `Sisa Surat Jalan ${note.doNumber} dari sebelum pembaruan belum diputuskan. Minta akuntan menyelesaikannya di Jurnal Peralihan dulu.`,
      DELIVERY_BILLING_OLD_REST,
    );
  }
}

function sourceOf(note: NoteWithLines, noteLine: NoteWithLines['items'][number], billed: BilledDeliveryLine): DeliveryLineSource {
  const name = noteLine.itemName;
  const no = note.doNumber;
  if ((billed.inventoryItemId ?? null) !== (noteLine.inventoryItemId ?? null)) {
    throw new BusinessError(`Barang baris "${name}" di Invoice berbeda dari Surat Jalan ${no}.`, DELIVERY_BILLING_LINE_MISMATCH);
  }
  const open = Decimal.max(openQuantity(noteLine), 0);
  if (new Decimal(billed.quantity).gt(open)) {
    throw new BusinessError(
      `Sisa "${name}" di Surat Jalan ${no} hanya ${open.toString()} ${noteLine.unit}, tidak bisa ditagih ${new Decimal(billed.quantity).toString()}.`,
      DELIVERY_BILLING_OVER_REST,
    );
  }
  if (billed.warehouseId && billed.warehouseId !== noteLine.warehouseId) {
    throw new BusinessError(`Gudang baris "${name}" di Invoice berbeda dari Surat Jalan ${no}.`, DELIVERY_BILLING_LINE_MISMATCH);
  }
  if (billed.unit && !sameUnit(billed.unit, noteLine.unit)) {
    throw new BusinessError(`Satuan baris "${name}" di Invoice berbeda dari Surat Jalan ${no}.`, DELIVERY_BILLING_LINE_MISMATCH);
  }

  if (!noteLine.inventoryItemId) {
    return { warehouseId: noteLine.warehouseId, unit: noteLine.unit, unitCostLoaded: null };
  }
  const movement = noteLine.stockMovement;
  if (!movement || !isOwnActiveMovement(note.id, movement)) {
    throw new BusinessError(
      `Baris "${noteLine.itemName}" di Surat Jalan ${note.doNumber} tidak punya mutasi stok keluar aktif dari Surat Jalan itu, jadi tidak bisa ditagih.`,
      DELIVERY_BILLING_NO_MOVEMENT,
    );
  }
  const cost = new Decimal(movement.valueDelta.toString()).negated();
  const quantity = new Decimal(noteLine.quantity.toString());
  const unitCostLoaded = quantity.isZero() ? new Decimal(0) : cost.div(quantity).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  return { warehouseId: noteLine.warehouseId, unit: noteLine.unit, unitCostLoaded };
}
