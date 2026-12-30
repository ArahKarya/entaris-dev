// Billing state of delivery notes per line (rule 28; plan section 1.3): billed + returned before billing +
// closed never exceeds the quantity. One writer, syncDeliveryBillingInTx, which recounts from the documents.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, startOfBusinessDay } from '../utils/businessDate';
import { isBillableNote, type NoteType } from './deliveryCost';

type Tx = Prisma.TransactionClient;

export type DeliveryBillingStatus = 'Unbilled' | 'Partial' | 'Billed' | 'Closed' | 'NotBillable';

/** A note line with the quantities as they were on a day. */
export interface OpenLine {
  deliveryOrderId: string;
  deliveryOrderItemId: string;
  inventoryItemId: string | null;
  quantity: Decimal;
  invoiced: Decimal;
  returnedUnbilled: Decimal;
  closed: Decimal;
  /** quantity - invoiced - returnedUnbilled - closed. */
  open: Decimal;
}

const ZERO = new Decimal(0);
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const sumQty = (rows: readonly { quantity: Prisma.Decimal }[]): Decimal => rows.reduce((sum, r) => sum.plus(dec(r.quantity)), ZERO);

/** The active documents of the lines up to the end of `day`; all of them without a day. */
function lineSelect(day: string | undefined) {
  const until = day === undefined ? {} : { date: { lt: startOfBusinessDay(addDays(day, 1)) } };
  const dayDate = day === undefined ? null : new Date(`${day}T00:00:00.000Z`);
  return {
    id: true, inventoryItemId: true, quantity: true, qtyInvoiced: true, qtyReturnedUnbilled: true, qtyClosed: true,
    stockMovement: { select: { referenceType: true } },
    invoiceItems: {
      where: { salesInvoice: { status: { not: 'Cancelled' }, ...until } },
      select: { quantity: true, salesInvoice: { select: { id: true, date: true, invoiceNumber: true } } },
    },
    returnItems: { where: { salesReturn: { status: { not: 'Cancelled' }, ...until } }, select: { quantity: true } },
    closureLines: {
      where: { closure: dayDate === null ? { reopenedDay: null } : { closedDay: { lte: dayDate }, OR: [{ reopenedDay: null }, { reopenedDay: { gt: dayDate } }] } },
      select: { quantity: true },
    },
  } satisfies Prisma.DeliveryOrderItemSelect;
}

async function loadNotes(db: Tx, noteIds: readonly string[], day?: string) {
  const notes = await db.deliveryOrder.findMany({
    where: { id: { in: [...new Set(noteIds)] } },
    select: {
      id: true, status: true, noteType: true, billingStatus: true, costPostedBy: true, invoiceId: true, invoicedAt: true,
      items: { select: lineSelect(day), orderBy: { id: 'asc' } },
    },
    orderBy: { id: 'asc' },
  });
  const moved = new Set((await db.stockMovement.findMany({
    where: { referenceType: 'DeliveryOrder', referenceId: { in: notes.map((n) => n.id) }, isCancelled: false },
    select: { referenceId: true }, distinct: ['referenceId'],
  })).map((m) => m.referenceId));
  return notes.map((note) => ({ ...note, fromInvoice: isFromInvoice(note, moved.has(note.id)) }));
}

type LoadedNote = Awaited<ReturnType<typeof loadNotes>>[number];

/** Made from an old direct Invoice, which had billed it before it existed: the note moved no stock itself. */
function isFromInvoice(
  note: { costPostedBy: string | null; items: readonly { inventoryItemId: string | null; stockMovement: { referenceType: string | null } | null }[] },
  movedStock: boolean,
): boolean {
  return note.costPostedBy === 'INVOICE'
    && (note.items.some((l) => l.stockMovement?.referenceType === 'SalesInvoice') || (!movedStock && note.items.some((l) => l.inventoryItemId)));
}

function openLine(note: LoadedNote, line: LoadedNote['items'][number]): OpenLine {
  const quantity = dec(line.quantity);
  const billed = sumQty(line.invoiceItems);
  // An old Invoice may bill more than was delivered (-CORR-QTY); a new one never does.
  const invoiced = note.fromInvoice ? quantity : note.costPostedBy === 'INVOICE' ? Decimal.min(billed, quantity) : billed;
  const returnedUnbilled = sumQty(line.returnItems);
  const closed = sumQty(line.closureLines);
  return {
    deliveryOrderId: note.id, deliveryOrderItemId: line.id, inventoryItemId: line.inventoryItemId, quantity, invoiced, returnedUnbilled, closed,
    open: quantity.minus(invoiced).minus(returnedUnbilled).minus(closed),
  };
}

function statusOf(note: LoadedNote, lines: readonly OpenLine[]): DeliveryBillingStatus {
  // A note released by the cancel of its direct Invoice delivers nothing: it stays as it is.
  if (!isBillableNote(note.noteType as NoteType) || note.billingStatus === 'NotBillable') return 'NotBillable';
  const invoiced = lines.some((l) => l.invoiced.gt(0));
  if (lines.length === 0 || lines.some((l) => l.open.gt(0))) return invoiced ? 'Partial' : 'Unbilled';
  return invoiced && lines.every((l) => l.closed.isZero()) ? 'Billed' : 'Closed';
}

/** First Invoice of the note, by date then number: display only. */
function firstInvoice(note: LoadedNote): { invoiceId: string | null; invoicedAt: Date | null } {
  const [first] = note.items.flatMap((l) => l.invoiceItems.map((i) => i.salesInvoice))
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a.invoiceNumber.localeCompare(b.invoiceNumber));
  if (first) return { invoiceId: first.id, invoicedAt: first.date };
  return note.fromInvoice ? { invoiceId: note.invoiceId, invoicedAt: note.invoicedAt } : { invoiceId: null, invoicedAt: null };
}

/**
 * Recomputes qty_invoiced, qty_returned_unbilled, qty_closed, billing_status and the display link of the
 * notes from their active documents. The caller holds the note rows, in id order. A cancelled note keeps
 * its display link and has no quantities.
 */
export async function syncDeliveryBillingInTx(tx: Tx, noteIds: readonly string[]): Promise<void> {
  if (noteIds.length === 0) return;
  for (const note of await loadNotes(tx, noteIds)) {
    const cancelled = note.status === 'Cancelled';
    const lines = note.items.map((line) => openLine(note, line));
    for (const [i, line] of lines.entries()) {
      const stored = note.items[i];
      const next = cancelled ? { invoiced: ZERO, returnedUnbilled: ZERO, closed: ZERO } : line;
      if (next.invoiced.eq(dec(stored.qtyInvoiced)) && next.returnedUnbilled.eq(dec(stored.qtyReturnedUnbilled)) && next.closed.eq(dec(stored.qtyClosed))) continue;
      await tx.deliveryOrderItem.update({
        where: { id: stored.id },
        data: { qtyInvoiced: next.invoiced.toString(), qtyReturnedUnbilled: next.returnedUnbilled.toString(), qtyClosed: next.closed.toString() },
      });
    }
    if (cancelled) continue;
    await tx.deliveryOrder.update({ where: { id: note.id }, data: { billingStatus: statusOf(note, lines), ...firstInvoice(note) } });
  }
}

/**
 * Quantities at the end of `day` (YYYY-MM-DD), by the dates of Invoices, returns, closings and reopenings.
 * Notes that are cancelled or never billed (another type, or released by an old Invoice cancel) are left out.
 */
export async function openDeliveryQuantities(db: Tx, noteIds: readonly string[], day: string): Promise<OpenLine[]> {
  if (noteIds.length === 0) return [];
  const notes = await loadNotes(db, noteIds, day);
  return notes
    .filter((note) => note.status === 'Submitted' && note.billingStatus !== 'NotBillable')
    .flatMap((note) => note.items.map((line) => openLine(note, line)));
}
