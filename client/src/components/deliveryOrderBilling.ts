/** What a Surat Jalan can still do, read from its type and billing state (server: services/deliveryBillingSync.ts). */
export const NOTE_TYPES = ['SALES', 'SAMPLE', 'DONATION', 'REPLACEMENT', 'CONSIGNMENT_RETURN'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

export type BillingStatus = 'Unbilled' | 'Partial' | 'Billed' | 'NotBillable' | 'Closed';

interface NoteState {
  status: string;
  noteType?: NoteType;
  billingStatus?: BillingStatus;
}

interface NoteLineUse {
  quantity?: number | string;
  qtyInvoiced?: number | string;
  qtyReturnedUnbilled?: number | string;
  qtyClosed?: number | string;
}

export interface NoteUse extends NoteState {
  invoice?: unknown;
  items?: readonly NoteLineUse[];
}

export const isSale = (note: Pick<NoteState, 'noteType'>) => (note.noteType ?? 'SALES') === 'SALES';

/** A posted sale with a quantity that no Invoice, return or closing took yet. */
export const canBill = (note: NoteState) =>
  note.status === 'Submitted' && (note.billingStatus === 'Unbilled' || note.billingStatus === 'Partial');

/** Goods of a sale that went back to stock when its old Invoice was cancelled. */
export const isReleased = (note: NoteState) => note.status === 'Submitted' && isSale(note) && note.billingStatus === 'NotBillable';

/** Cancel: posted, and nothing of it billed, returned or closed (server: assertNoteUnused). */
export function canCancelNote(note: NoteUse): boolean {
  const used = (note.items ?? []).some((l) => [l.qtyInvoiced, l.qtyReturnedUnbilled, l.qtyClosed].some((qty) => Number(qty ?? 0) > 0));
  return note.status === 'Submitted' && !note.invoice && !used;
}

export const canEditNote = (note: NoteUse) => canCancelNote(note) && !isReleased(note);

/**
 * Retur before billing: every note type may go back (design-cogs, lane L10), not a released sale, and only while a
 * line has something no Invoice, return or closing took (server: salesReturnDeliveryList.ts RETURNABLE).
 */
export function canReturnNote(note: NoteUse): boolean {
  if (note.status !== 'Submitted' || isReleased(note)) return false;
  const used = (l: NoteLineUse) => [l.qtyInvoiced, l.qtyReturnedUnbilled, l.qtyClosed].reduce<number>((sum, qty) => sum + Number(qty ?? 0), 0);
  return (note.items ?? []).some((l) => Number(l.quantity ?? 0) > used(l));
}
