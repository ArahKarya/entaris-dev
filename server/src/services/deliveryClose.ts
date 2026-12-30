// Closing what a delivery note will not bill, and reopening it (rule 28; plan section 1.3 point 4).
import type { Prisma } from '@prisma/client';
import type Decimal from 'decimal.js';
import { pendingLane } from './step12Pending';

type Tx = Prisma.TransactionClient;

export const REST_CLOSE_KINDS = ['SHORT', 'NOT_CHARGED'] as const;
/** SHORT: less was received, no journal. NOT_CHARGED: received but not billed, its VAT stays due. */
export type RestCloseKind = (typeof REST_CLOSE_KINDS)[number];

/** Closing and reopening both need a written reason. */
export const REST_REASON_MIN = 10;

export interface CloseRestInput {
  deliveryOrderId: string;
  kind: RestCloseKind;
  reason: string;
  /** YYYY-MM-DD. */
  day: string;
  /** Default: the whole rest of every line. */
  lines?: ReadonlyArray<{ deliveryOrderItemId: string; quantity: Decimal.Value }>;
}

export interface ReopenRestInput {
  closureId: string;
  reason: string;
  /** YYYY-MM-DD. */
  day: string;
}

export interface RestClosureResult {
  closureId: string;
  /** Journal of the VAT that stays due, or of its opposite on a reopening; null when none was posted. */
  journalId: string | null;
}

export async function closeDeliveryRestInTx(_tx: Tx, _input: CloseRestInput, _actorId: string): Promise<RestClosureResult> {
  return pendingLane('closeDeliveryRestInTx', 'L6');
}

export async function reopenDeliveryRestInTx(_tx: Tx, _input: ReopenRestInput, _actorId: string): Promise<RestClosureResult> {
  return pendingLane('reopenDeliveryRestInTx', 'L6');
}
