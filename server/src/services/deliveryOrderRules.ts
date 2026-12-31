// What a delivery note of each type may hold, and when it may still be changed (plan sections 1.2 and 1.3).
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { isBillableNote, isFreeGoodsNote, type NoteType } from './deliveryCost';
import { assertNotConsigned, ITEM_CONSIGNED } from './inventory/consignmentGuard';

type Tx = Prisma.TransactionClient;

/** Error code (400): a stock line of a sales note is priced at Rp0. */
export const DO_ZERO_PRICE = 'DO_ZERO_PRICE';
/** Error code (400): a price on a note that is not a sale. */
export const DO_PRICE_NOT_ALLOWED = 'DO_PRICE_NOT_ALLOWED';
/** Error code (400): negative stock on a note that is not a sale. */
export const DO_NEGATIVE_STOCK_SALES_ONLY = 'DO_NEGATIVE_STOCK_SALES_ONLY';
/** Error code (400): an edit names another type than the note has. */
export const DO_TYPE_LOCKED = 'DO_TYPE_LOCKED';
/** Error code (400): something of the note is billed, returned or closed. */
export const DO_IN_USE = 'DO_IN_USE';
/** Error code (400): the note was made from a direct Invoice that is cancelled; nothing is delivered on it. */
export const DO_RELEASED = 'DO_RELEASED';

/** Error code (400): a role that needs approval edits goods given away. */
export const DO_APPROVED = 'DO_APPROVED';

export interface TypedPrice {
  price?: Decimal.Value | null;
  priceDiscount?: Decimal.Value | null;
  priceTaxPct?: Decimal.Value | null;
}

export const hasTypedPrice = (line: TypedPrice): boolean =>
  [line.price, line.priceDiscount, line.priceTaxPct].some((v) => v !== undefined && v !== null);

/** Prices, discounts and rates of a note line are stored with 2 decimals; every rule reads the stored value. */
export const storedDecimal = (value: Decimal.Value): Decimal => new Decimal(value).toDecimalPlaces(2);

const zeroPrice = (itemName: string): BusinessError => new BusinessError(
  `Harga '${itemName}' tidak boleh Rp0. Untuk barang yang diberikan gratis, pilih jenis Surat Jalan Sampel, Sumbangan atau Pengganti.`,
  DO_ZERO_PRICE,
);

/** Net price of one unit after the line discount, above 0. */
const hasNetPrice = (price: Decimal.Value, discountPct: Decimal.Value): boolean =>
  storedDecimal(price).times(new Decimal(100).minus(storedDecimal(discountPct))).gt(0);

/** Goods given away are a sample, donation or replacement, never a sale at Rp0 (rule 10). */
export function assertPriceAboveZero(line: { itemName: string; inventoryItemId?: string | null } & TypedPrice): void {
  if (!line.inventoryItemId || line.price === undefined || line.price === null) return;
  if (!hasNetPrice(line.price, line.priceDiscount ?? 0)) throw zeroPrice(line.itemName);
}

/**
 * The same rule on the Invoice, for a note without a price: goods of a Surat Jalan are not billed at Rp0. A
 * line whose Sales Order gave them at Rp0 passes, since old orders are accepted as they are.
 */
export async function assertBilledAboveZero(
  tx: Tx, lines: readonly { itemName: string; inventoryItemId: string | null; deliveryOrderItemId: string | null; amount: number }[],
): Promise<void> {
  const free = lines.filter((l) => l.inventoryItemId && l.deliveryOrderItemId && l.amount <= 0);
  if (free.length === 0) return;
  const ordered = await tx.deliveryOrderItem.findMany({
    where: { id: { in: free.map((l) => l.deliveryOrderItemId!) } }, select: { id: true, salesOrderItem: { select: { rate: true, discount: true } } },
  });
  const freeOnOrder = new Set(ordered.flatMap(({ id, salesOrderItem: o }) =>
    (o && !hasNetPrice(o.rate.toString(), o.discount.toString()) ? [id] : [])));
  const refused = free.find((l) => !freeOnOrder.has(l.deliveryOrderItemId!));
  if (refused) throw zeroPrice(refused.itemName);
}

type RuleLine = { inventoryItemId?: string | null; itemName: string } & TypedPrice;

/** Consigned goods leave only on a consignment return, and only to their owner. */
async function assertOwnership(tx: Tx, type: NoteType, partyId: string, lines: readonly RuleLine[]): Promise<void> {
  const ids = lines.map((l) => l.inventoryItemId);
  if (type !== 'CONSIGNMENT_RETURN') return assertNotConsigned(tx, ids, isBillableNote(type) ? 'Surat Jalan penjualan' : 'Surat Jalan ini');
  const others = await tx.inventoryItem.findMany({
    where: { id: { in: ids.filter((id): id is string => !!id) }, OR: [{ consignmentOwnerId: null }, { consignmentOwnerId: { not: partyId } }] },
    select: { name: true }, orderBy: { name: 'asc' },
  });
  if (others.length === 0) return;
  throw new BusinessError(`Pengembalian titipan hanya untuk barang titipan Customer ini: ${others.map((i) => i.name).join(', ')} bukan titipannya.`, ITEM_CONSIGNED);
}

/** The rules of the type, before the first write of a submit or an edit. */
export async function assertNoteTypeRules(
  tx: Tx, type: NoteType, body: { partyId: string; items: readonly RuleLine[] },
): Promise<void> {
  await assertOwnership(tx, type, body.partyId, body.items);
  if (!isBillableNote(type)) {
    if (body.items.some(hasTypedPrice)) throw new BusinessError('Harga hanya diisi pada Surat Jalan penjualan.', DO_PRICE_NOT_ALLOWED);
    return;
  }
  body.items.forEach(assertPriceAboveZero);
}

/** Refused before the request is queued or posted; an approved request ignores the flag instead (deliveryOrderSubmit.ts). */
export function assertNegativeStockAllowed(type: NoteType, allowNegativeStock: boolean | undefined): void {
  if (!allowNegativeStock || isBillableNote(type)) return;
  throw new BusinessError('Stok minus hanya boleh untuk Surat Jalan penjualan. Tambah stok dulu.', DO_NEGATIVE_STOCK_SALES_ONLY);
}

/** Value of the goods at today's average cost: the amount a request for goods given away is approved on. */
export async function estimateNoteCost(tx: Tx, lines: readonly { inventoryItemId?: string | null; quantity: number }[]): Promise<number> {
  const items = await tx.inventoryItem.findMany({
    where: { id: { in: lines.flatMap((l) => l.inventoryItemId ?? []) } }, select: { id: true, averageCost: true },
  });
  const cost = new Map(items.map((i) => [i.id, i.averageCost.toString()]));
  return lines.reduce((sum, l) => sum.plus(new Decimal(l.quantity).times(cost.get(l.inventoryItemId ?? '') ?? 0)), new Decimal(0)).toDecimalPlaces(2).toNumber();
}

/** Goods given away need approval from a role that does not bypass it; a consignment return gives nothing away. */
export const noteNeedsApproval = isFreeGoodsNote;

/**
 * Goods given away were approved for these lines: a role that must ask for approval cannot change them
 * afterwards. Header fields stay open to it (PATCH), and so does a cancel.
 */
export async function assertEditKeepsApproval(tx: Tx, noteId: string): Promise<void> {
  const note = await tx.deliveryOrder.findUnique({ where: { id: noteId }, select: { doNumber: true, noteType: true } });
  if (!note || !noteNeedsApproval(note.noteType as NoteType)) return;
  throw new BusinessError(`Isi Surat Jalan ${note.doNumber} sudah disetujui sebagai barang tanpa ditagih. Batalkan lalu ajukan yang baru.`, DO_APPROVED);
}

export interface NoteUse {
  invoiceId: string | null;
  costPostedBy: string | null;
  items: readonly { qtyInvoiced: Prisma.Decimal; qtyReturnedUnbilled: Prisma.Decimal; qtyClosed: Prisma.Decimal }[];
}

/**
 * A note may be edited or cancelled only while nothing of it is billed, returned or closed; after that the
 * goods come back through a return. Read under the note's row lock.
 */
export function assertNoteUnused(note: NoteUse): void {
  if (note.invoiceId || note.costPostedBy === 'INVOICE' || note.items.some((l) => l.qtyInvoiced.gt(0))) {
    throw new BusinessError('Surat Jalan sudah masuk Invoice. Batalkan dulu Invoice-nya, atau buat retur.', DO_IN_USE);
  }
  if (note.items.some((l) => l.qtyReturnedUnbilled.gt(0))) {
    throw new BusinessError('Surat Jalan sudah punya retur. Batalkan dulu returnya.', DO_IN_USE);
  }
  if (note.items.some((l) => l.qtyClosed.gt(0))) {
    throw new BusinessError('Sisa Surat Jalan sudah ditutup. Buka kembali sisanya dulu.', DO_IN_USE);
  }
}

/** A released note delivers nothing any more: it can only be cancelled. */
export function assertNotReleased(note: { doNumber: string; noteType: string; billingStatus: string }): void {
  if (!isBillableNote(note.noteType as NoteType) || note.billingStatus !== 'NotBillable') return;
  throw new BusinessError(`Barang Surat Jalan ${note.doNumber} sudah kembali ke stok saat Invoice-nya dibatalkan. Batalkan Surat Jalan ini lalu buat yang baru.`, DO_RELEASED);
}
