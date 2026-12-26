// Allocation proposal for the payment form (E4-R9 / E5-R5, PR-8.P7). The form always sends the full
// `allocations` list, so the server runs its own FIFO only for payloads without one (AIRA, old
// clients). The FIFO here is a proposal the user may change: oldest first, as
// GET /parties/:id/open-invoices orders them, never an invoice dated after the payment (the server
// refuses that with PAYMENT_ALLOCATION_AFTER_PAYMENT). Amounts are added in cents.
import { toLocalIsoDate } from './date';

export interface OpenInvoiceRow {
  id: string;
  invoiceNumber: string;
  date: string;
  dueDate?: string | null;
  outstanding: string | number;
}

/** Amount per invoice id; an invoice without an entry (or 0) is not allocated. */
export type AllocationLines = Readonly<Record<string, number>>;

export interface AllocationSummary {
  /** Σ lines. */
  allocated: number;
  /** amount − allocated; negative when the lines exceed the amount. */
  remainder: number;
  /** The part of the remainder the party's balance without an invoice takes. */
  toOpening: number;
  /** What is left after that: refused unless it becomes a deposit (decision #12). */
  excess: number;
}

/** Same tolerance as the server's OUTSTANDING_TOLERANCE. */
export const ALLOCATION_TOLERANCE = 0.01;

const cents = (n: number): number => Math.round(n * 100);
const fromCents = (c: number): number => c / 100;

/** Calendar day of an invoice date (date-only values are kept; timestamps read in the browser's zone). */
export function invoiceDay(date: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : toLocalIsoDate(new Date(date));
}

export function isAllocatable(invoice: OpenInvoiceRow, paymentDate: string): boolean {
  return invoiceDay(invoice.date) <= paymentDate;
}

export function fifoAllocations(invoices: readonly OpenInvoiceRow[], amount: number, paymentDate: string): AllocationLines {
  const lines: Record<string, number> = {};
  let left = cents(amount);
  for (const inv of invoices) {
    if (left <= 0) break;
    if (!isAllocatable(inv, paymentDate)) continue;
    const take = Math.min(left, cents(Number(inv.outstanding)));
    if (take <= 0) continue;
    lines[inv.id] = fromCents(take);
    left -= take;
  }
  return lines;
}

export function summarizeAllocation(i: { amount: number; lines: AllocationLines; openingOutstanding: number }): AllocationSummary {
  const allocated = Object.values(i.lines).reduce((s, v) => s + cents(v || 0), 0);
  const remainder = cents(i.amount) - allocated;
  const toOpening = remainder > 0 ? Math.min(remainder, Math.max(0, cents(i.openingOutstanding))) : 0;
  const excess = remainder > 0 ? remainder - toOpening : 0;
  return { allocated: fromCents(allocated), remainder: fromCents(remainder), toOpening: fromCents(toOpening), excess: fromCents(excess) };
}

/** Lines the server would refuse: above the Invoice's outstanding, or on an Invoice dated after the payment. */
export function invalidAllocationIds(invoices: readonly OpenInvoiceRow[], lines: AllocationLines, paymentDate: string): Set<string> {
  const bad = new Set<string>();
  for (const inv of invoices) {
    const value = lines[inv.id] ?? 0;
    if (value <= 0) continue;
    if (!isAllocatable(inv, paymentDate) || value - Number(inv.outstanding) > ALLOCATION_TOLERANCE) bad.add(inv.id);
  }
  return bad;
}

/** What the payment settles: a receipt sales Invoices, a payment out purchase Invoices. */
export type AllocationInvoiceType = 'SalesInvoice' | 'PurchaseInvoice';

export interface AllocationBody {
  invoiceType: AllocationInvoiceType;
  invoiceId: string;
  amount: number;
}

/** The `allocations` body: every line with an amount, in the order of the list. */
export function allocationPayload(
  invoices: readonly OpenInvoiceRow[],
  lines: AllocationLines,
  invoiceType: AllocationInvoiceType,
): AllocationBody[] {
  return invoices
    .filter((inv) => (lines[inv.id] ?? 0) > 0)
    .map((inv) => ({ invoiceType, invoiceId: inv.id, amount: lines[inv.id] }));
}

/**
 * The `overpayment` body. A deposit is asked for only when the user chose it and something is left
 * after the invoices; the server still lets the party's opening take its part first.
 */
export function overpaymentMode(remainder: number, depositChosen: boolean): 'reject' | 'deposit' {
  return depositChosen && remainder > ALLOCATION_TOLERANCE ? 'deposit' : 'reject';
}
