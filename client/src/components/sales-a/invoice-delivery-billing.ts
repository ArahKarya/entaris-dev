/**
 * Client-side mirror of the delivery billing rules the server enforces on submit
 * (server/src/services/deliveryOrderBilling.ts): a Surat Jalan is billed whole on one invoice,
 * dated on or after the note. The server stays the authority; this only explains early.
 */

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
