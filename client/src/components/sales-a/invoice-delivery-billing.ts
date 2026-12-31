/**
 * Client-side mirror of the delivery billing rules the server enforces on submit
 * (server/src/services/deliveryOrderBilling.ts): an invoice bills lines of a Surat Jalan up to what is
 * left of them, dated on or after the note. The server stays the authority; this only explains early.
 */
import type { PendingDO, PendingDOItem } from './InvoiceDOPicker';
import type { InvoiceItem } from './InvoiceLineRow';

export interface SelectedNote {
  doNumber: string;
  /** ISO date or date-time; the first 10 characters are the business day. */
  date: string;
}

/** Numbers of the selected notes dated after the invoice day (`YYYY-MM-DD`). */
export function notesDatedAfter(notes: readonly SelectedNote[], invoiceDay: string): string[] {
  const day = invoiceDay.slice(0, 10);
  if (!day) return [];
  return notes.filter((n) => n.date.slice(0, 10) > day).map((n) => n.doNumber);
}

/** What an invoice can still bill of a line. */
export const openQtyOf = (line: Pick<PendingDOItem, 'quantity' | 'openQty'>): number => Number(line.openQty ?? line.quantity) || 0;

/** Price of a line: its Sales Order line's, else the one typed on the note. PPN likewise; a WAPU customer is billed without it. */
function pricesOf(note: PendingDO, line: PendingDOItem, isWapu: boolean): Pick<InvoiceItem, 'rate' | 'discount' | 'taxPct' | 'pphPct'> {
  const ordered = line.salesOrderItem;
  return {
    rate: Number(ordered?.rate ?? line.price) || 0,
    discount: Number(ordered ? ordered.discount : line.priceDiscount) || 0,
    taxPct: isWapu ? 0 : Number(note.salesOrder?.taxPct ?? line.priceTaxPct) || 0,
    pphPct: Number(ordered?.pphPct) || 0,
  };
}

const isFree = (row: Pick<InvoiceItem, 'rate' | 'discount'>): boolean => !((Number(row.rate) || 0) * (100 - (Number(row.discount) || 0)) > 0);

/** Invoice rows for everything left to bill of a note. */
export function rowsOfNote(note: PendingDO, isWapu: boolean): InvoiceItem[] {
  return note.items.filter((line) => openQtyOf(line) > 0).map((line) => ({
    id: crypto.randomUUID(),
    itemName: line.itemName || line.inventoryItem?.name || '',
    itemType: 'product',
    inventoryItemId: line.inventoryItemId ?? '',
    warehouseId: line.warehouseId ?? '',
    serviceItemId: '',
    accountId: '',
    description: line.description ?? '',
    quantity: openQtyOf(line),
    unit: line.unit,
    ...pricesOf(note, line, isWapu),
    deliveryOrderItemId: line.id,
    deliveryOrderNumber: note.doNumber,
    openQty: openQtyOf(line),
    ...(line.salesOrderItem && isFree({ rate: Number(line.salesOrderItem.rate), discount: Number(line.salesOrderItem.discount) }) && { freeOnOrder: true }),
  }));
}

/** The notes with the quantities the rows bill, for their part of the Sales Order's discount and charges. */
export function notesAsBilled(notes: readonly PendingDO[], rows: readonly InvoiceItem[]): PendingDO[] {
  const billed = new Map(rows.flatMap((row) => (row.deliveryOrderItemId ? [[row.deliveryOrderItemId, Number(row.quantity) || 0] as const] : [])));
  return notes
    .map((note) => ({ ...note, items: note.items.filter((line) => billed.has(line.id)).map((line) => ({ ...line, quantity: billed.get(line.id)! })) }))
    .filter((note) => note.items.length > 0);
}

/** Row numbers (from 1) that bill nothing, or more than is left of their Surat Jalan line. */
export function rowsOverRest(rows: readonly InvoiceItem[]): number[] {
  return rows.flatMap((row, index) => (row.deliveryOrderItemId && row.openQty !== undefined && !(row.quantity > 0 && row.quantity <= row.openQty) ? [index + 1] : []));
}

/** Row numbers (from 1) of goods from a Surat Jalan that would be billed at Rp 0; goods given away have a Surat Jalan type of their own. */
export function rowsWithoutPrice(rows: readonly InvoiceItem[]): number[] {
  return rows.flatMap((row, index) => (row.deliveryOrderItemId && row.inventoryItemId && !row.freeOnOrder && isFree(row) ? [index + 1] : []));
}
