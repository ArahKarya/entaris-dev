// Closing an approval request without a decision (plan step 13, PR-13.N2): its requester takes it back,
// or sends another one in its place. Nothing it asked for was carried out, so nothing is reversed; only
// what waited for it is given back. The claim is the one of a decision (approvalClaim.ts): of a
// withdrawal and an approval at the same moment exactly one goes through.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { STALE_STATUS } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { APPROVAL_ALREADY_DECIDED, claimApprovalDecision } from './approvalClaim';
import { assertSameScheduleMaker, type RequestSession } from './approvalOrigin';
import { returnDraftToEditable } from './productionRunDraft';
import { applyPurchaseOrderApprovalDecisionInTx } from './purchaseOrderSubmit';

type Tx = Prisma.TransactionClient;

export const WITHDRAWN = 'Withdrawn';
/** Audit action of a requester closing their own request (audit_trail.action). */
export const WITHDRAW_AUDIT_ACTION = 'APPROVAL_WITHDRAW';
/** The request to be replaced was approved, runs, or already has a replacement (409): nothing was submitted or run. */
export const APPROVAL_NOT_REPLACEABLE = 'APPROVAL_NOT_REPLACEABLE';

/** `notes` of a request another one took the place of, in the same transaction. */
const REPLACED_NOTE = 'Diganti dengan permintaan baru.';
/** `notes` when the call in its place runs at once. The request stays closed if that call is refused. */
const REPLACED_BY_CALL_NOTE = 'Ditarik karena panggilan penggantinya langsung dijalankan.';

/** Pending, or sent back to the requester, who could still submit it again. */
const OPEN: readonly string[] = ['Pending', 'NeedsRevision'];
/** Closed without an effect: there is nothing left to take back. */
const CLOSED: readonly string[] = ['Rejected', 'Expired', WITHDRAWN];

async function ownRequest(tx: Tx, session: RequestSession, id: string): Promise<ApprovalRequest> {
  const request = await tx.approvalRequest.findUnique({ where: { id } });
  // The same answer for someone else's: it tells nothing about it.
  if (!request || request.requestedBy !== session.userId) throw new BusinessError('Pengajuan tidak ditemukan.', undefined, 404);
  await assertSameScheduleMaker(tx, session, request.scheduledBy);
  return request;
}

async function closeInTx(tx: Tx, request: ApprovalRequest, session: RequestSession, note: string): Promise<void> {
  await claimApprovalDecision(tx, request, { status: WITHDRAWN, decidedAt: new Date(), ...(note ? { notes: note } : {}) }, request.status);
  // A request sent back already gave these back, and the document may wait for a later one.
  if (request.status === 'Pending') {
    if (request.documentType === 'PurchaseOrder' && request.documentId) await applyPurchaseOrderApprovalDecisionInTx(tx, request.documentId, 'withdraw');
    if (request.documentType === 'ProductionRun') await returnDraftToEditable(tx, request.id, note, 'Pengajuan ditarik');
  }
  await tx.auditLog.create({
    data: {
      userId: session.userId, action: WITHDRAW_AUDIT_ACTION, entityType: 'approvals', entityId: request.id, via: session.via ?? null,
      oldValues: { status: request.status }, newValues: { status: WITHDRAWN, note: note || null, documentType: request.documentType, documentNumber: request.documentNumber },
    },
  });
}

/** The requester takes back a request nobody has approved. Throws 404 for someone else's, STALE_STATUS (409) once it was decided. */
export async function withdrawOwnRequestInTx(tx: Tx, session: RequestSession, id: string, note: string): Promise<void> {
  const request = await ownRequest(tx, session, id);
  if (!OPEN.includes(request.status)) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS, 409);
  await closeInTx(tx, request, session, note.trim());
}

export interface ReplaceOptions {
  /** The new call does not wait for approval: it runs after this. */
  runsAtOnce?: boolean;
  /** The new call was already submitted: finding the old request replaced is no error. */
  resent?: boolean;
}

/**
 * Closes the request a new call takes the place of. One that was closed without an effect needs nothing.
 * Throws APPROVAL_NOT_REPLACEABLE when both could take effect: the old one was approved or runs, or a
 * replacement of it already waits.
 */
export async function closeReplacedInTx(tx: Tx, session: RequestSession, id: string, { runsAtOnce, resent }: ReplaceOptions = {}): Promise<void> {
  const request = await ownRequest(tx, session, id);
  if (request.status === WITHDRAWN && request.notes === REPLACED_NOTE && !resent) {
    throw new BusinessError('Tidak dijalankan: permintaan itu sudah digantikan permintaan lain. Cari penggantinya di antara permintaan Anda, lalu ganti yang itu.', APPROVAL_NOT_REPLACEABLE, 409);
  }
  if (CLOSED.includes(request.status)) return;
  if (!OPEN.includes(request.status)) {
    throw new BusinessError('Tidak dijalankan: permintaan yang akan digantikan sudah disetujui atau sedang dijalankan. Cek hasilnya dulu.', APPROVAL_NOT_REPLACEABLE, 409);
  }
  await closeInTx(tx, request, session, runsAtOnce ? REPLACED_BY_CALL_NOTE : REPLACED_NOTE);
}
