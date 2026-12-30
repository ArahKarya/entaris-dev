// Approval of a production run whose output is valued by hand below the calculated cost (rule 17).
import type { Prisma } from '@prisma/client';
import type Decimal from 'decimal.js';

/** Error code: the run waits for approval; the route queues it (202). */
export const HPP_APPROVAL_REQUIRED = 'HPP_APPROVAL_REQUIRED';

export interface HppApprovalInput {
  /** Calculated cost minus the value typed, in rupiah; at or below 0 needs no approval. */
  variance: Decimal;
  actor: { id: string; role: string };
  /** The approval request being executed, or null for a direct submit. */
  approval: { id: string; approvedBy: string } | null;
}

/** Stub (L4): a lowered cost posts at once, as before step 12. */
export async function assertHppApproved(_tx: Prisma.TransactionClient, _input: HppApprovalInput): Promise<void> {}
