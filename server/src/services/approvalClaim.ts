// Atomic claim of an approval decision (E7-R1). The claim is the first write of the decision's
// transaction: `updateMany` filtered on the exact from-status, so a second decision that read the
// same Pending row waits for the row lock, re-evaluates the filter after the first commits, finds
// nothing and fails before any document, stock or journal moves.
//
// The filter also carries the amount, required role and payload the decider was checked against
// (approvalAuthority.assertCanDecide runs on the row read before the transaction). A request asked
// for a revision and resubmitted in between is Pending again, but with another amount, role or
// payload: the stale decision then fails instead of approving the new request with the old
// authority check and posting the old payload.

import { Prisma, type ApprovalRequest } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { STALE_STATUS } from '../utils/cancelClaim';
import { recordRequestEvent, type RequestEvent } from './aira/eventOutbox';

type Tx = Prisma.TransactionClient;

export const APPROVAL_ALREADY_DECIDED = 'Pengajuan sudah diproses.';

// A decision that waited on the row lock longer than its own transaction allows.
export const APPROVAL_BUSY = 'APPROVAL_BUSY';
export const APPROVAL_BUSY_MESSAGE = 'Pengajuan sedang diproses, coba lagi.';

/** Audit action of a request closed without a decision by its requester (audit_trail.action). */
export const WITHDRAW_AUDIT_ACTION = 'APPROVAL_WITHDRAW';

export interface ApprovalDecisionClaim {
  /** Withdrawn, Expired: closed without a decision (approvalWithdraw.ts, mcp/requestExpiry.ts). */
  status: 'Approved' | 'Rejected' | 'NeedsRevision' | 'Withdrawn' | 'Expired';
  approvedBy?: string;
  rejectedBy?: string;
  notes?: string;
  decidedAt: Date;
}

/** `notes` of a request that is closed: the reason somebody gave, and what an earlier run of it left (mcp/requestFate.ts). */
export const closingNote = (reason: string, ran: { closed: { message: string } } | null): string => (ran ? [reason, ran.closed.message].filter(Boolean).join(' · ') : reason);

/** What the AIRA engine hears of its request; nothing of one its own person took back (a replaced one: approvalWithdraw.ts). */
const EVENT_OF: Partial<Record<ApprovalDecisionClaim['status'], RequestEvent>> = {
  Approved: 'permintaan.disetujui', Rejected: 'permintaan.ditolak', NeedsRevision: 'permintaan.ditolak', Expired: 'permintaan.kedaluwarsa',
};

/** The fields of a request a decision was checked against and will execute. */
export type ApprovalDecisionSnapshot = Pick<ApprovalRequest, 'id' | 'amount' | 'requiredRole' | 'payload'>;

/** updateMany filter matching `request` only while it still has the snapshot's amount, role and payload. */
export function approvalSnapshotWhere(request: ApprovalDecisionSnapshot, status: string): Prisma.ApprovalRequestWhereInput {
  return {
    id: request.id,
    status,
    amount: request.amount,
    requiredRole: request.requiredRole,
    payload: request.payload === null ? { equals: Prisma.AnyNull } : { equals: request.payload as Prisma.InputJsonValue },
  };
}

/**
 * Moves the request from `from` to the decided status, or throws STALE_STATUS when another
 * decision got there first or the request changed since `request` was read. Not
 * `{ not: <target> }` like claimCancel: that would let a Rejected request become Approved. `from` stays a parameter for decisions out of other statuses.
 */
export async function claimApprovalDecision(
  tx: Tx,
  request: ApprovalDecisionSnapshot,
  data: ApprovalDecisionClaim,
  from = 'Pending',
): Promise<void> {
  const res = await tx.approvalRequest.updateMany({ where: approvalSnapshotWhere(request, from), data });
  if (res.count !== 1) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS);
  const event = EVENT_OF[data.status];
  if (event) await recordRequestEvent(tx, request.id, event);
}

/**
 * Whether an error at COMMIT is the database's own answer (a deferred trigger, a deadlock), so nothing
 * was saved. Without one (the connection was lost) the COMMIT may have gone through. An SQLSTATE always
 * has a digit; EPIPE of a lost connection does not.
 */
export function isDatabaseAnswer(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown }; cause?: { code?: unknown } } | null;
  return [e?.code, e?.meta?.code, e?.cause?.code].some((c) => typeof c === 'string' && /^(?!08|57P|P1)(?=.*\d)[0-9A-Z]{5}$/.test(c));
}

/**
 * Prisma's interactive-transaction error (P2028): the transaction timed out or could not start,
 * typically while waiting on the request row another decision holds.
 */
export function isTransactionBusyError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'P2028';
}
