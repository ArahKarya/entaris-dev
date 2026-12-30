// Billing state of delivery notes per line (rule 28; plan section 1.3): billed + returned before billing +
// closed never exceeds the quantity. One writer, syncDeliveryBillingInTx.
import type { Prisma } from '@prisma/client';
import type Decimal from 'decimal.js';
import { pendingLane } from './step12Pending';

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

/**
 * Recomputes qty_invoiced, qty_returned_unbilled, qty_closed and billing_status of the notes from their
 * active documents. The caller holds the note rows, in id order. Stub (L1): no-op, invoice_id still says "billed".
 */
export async function syncDeliveryBillingInTx(_tx: Tx, _noteIds: readonly string[]): Promise<void> {}

/** Quantities at the end of `day` (YYYY-MM-DD), by the dates of Invoices, returns, closings and reopenings. */
export async function openDeliveryQuantities(_db: Tx, _noteIds: readonly string[], _day: string): Promise<OpenLine[]> {
  return pendingLane('openDeliveryQuantities', 'L1');
}
