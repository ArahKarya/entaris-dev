// Closing an approval request without a decision (plan step 13, PR-13.N2): its requester takes it back,
// or sends another one in its place. Nothing is reversed; only what waited for it is given back. An AIRA
// request may have run although it waits (mcp/requestFate.ts): taking it back then says so, and nothing
// takes its place, because both would be recorded. The claim is the one of a decision (approvalClaim.ts):
// of a withdrawal and an approval at the same moment exactly one goes through.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { isAiToolDocumentType } from '../mcp/constants';
import type { EarlierRun } from '../mcp/requestFate';
import { STALE_STATUS } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { recordRequestEvent } from './aira/eventOutbox';
import { APPROVAL_ALREADY_DECIDED, claimApprovalDecision, closingNote, WITHDRAW_AUDIT_ACTION } from './approvalClaim';
import { assertSameScheduleMaker, type RequestSession } from './approvalOrigin';
import { returnDraftToEditable } from './productionRunDraft';
import { giveBackPurchaseOrderInTx } from './purchaseOrderSubmit';

type Tx = Prisma.TransactionClient;

export const WITHDRAWN = 'Withdrawn';
/** The request to be replaced was approved, ran, runs, or already has a replacement (409): nothing was submitted or run. */
export const APPROVAL_NOT_REPLACEABLE = 'APPROVAL_NOT_REPLACEABLE';

/** `notes` of a request another request or call took the place of: it can take no second one. */
const REPLACED_NOTE = 'Diganti pengajunya dengan yang baru.';
/** `notes` once the call in its place was surely refused: closed, but it may still be replaced. */
const REPLACEMENT_REFUSED_NOTE = 'Ditarik untuk diganti, tetapi panggilan penggantinya ditolak.';

/** Another request or call took the place of this one: it may still wait, or be recorded already. */
export const wasReplaced = ({ status, notes }: Pick<ApprovalRequest, 'status' | 'notes'>): boolean => status === WITHDRAWN && notes === REPLACED_NOTE;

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

// Loaded on demand like mcp/approve: mcp/queue.ts imports this file.
async function earlierRunInTx(tx: Tx, request: ApprovalRequest): Promise<EarlierRun | null> {
  if (!isAiToolDocumentType(request.documentType)) return null;
  const { earlierRunOf } = await import('../mcp/requestFate');
  return earlierRunOf(request, tx);
}

async function closeInTx(tx: Tx, request: ApprovalRequest, session: RequestSession, note: string): Promise<void> {
  await claimApprovalDecision(tx, request, { status: WITHDRAWN, decidedAt: new Date(), ...(note ? { notes: note } : {}) }, request.status);
  // A request sent back already gave these back, and the document may wait for a later one.
  if (request.status === 'Pending') {
    if (request.documentType === 'PurchaseOrder' && request.documentId) await giveBackPurchaseOrderInTx(tx, request.documentId);
    if (request.documentType === 'ProductionRun') await returnDraftToEditable(tx, request.id, note, 'Pengajuan ditarik');
  }
  await tx.auditLog.create({
    data: {
      userId: session.userId, action: WITHDRAW_AUDIT_ACTION, entityType: 'approvals', entityId: request.id, via: session.via ?? null,
      oldValues: { status: request.status }, newValues: { status: WITHDRAWN, note: note || null, documentType: request.documentType, documentNumber: request.documentNumber },
    },
  });
}

/**
 * The requester takes back a request nobody has approved. Returns what it left when it ran before.
 * Throws 404 for someone else's, STALE_STATUS (409) once it was decided.
 */
export async function withdrawOwnRequestInTx(tx: Tx, session: RequestSession, id: string, reason: string): Promise<EarlierRun | null> {
  const request = await ownRequest(tx, session, id);
  if (!OPEN.includes(request.status)) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS, 409);
  // Read before the claim, which fails when a run in between changed the request.
  const ran = await earlierRunInTx(tx, request);
  await closeInTx(tx, request, session, closingNote(reason.trim(), ran));
  return ran;
}

const notReplaceable = () => new BusinessError('Tidak dijalankan: permintaan yang akan digantikan sudah disetujui atau sedang dijalankan. Cek hasilnya dulu.', APPROVAL_NOT_REPLACEABLE, 409);
const alreadyRan = (ran: EarlierRun) => new BusinessError(`Tidak dijalankan: permintaan yang akan digantikan ternyata pernah dijalankan. ${ran.closed.message}`, APPROVAL_NOT_REPLACEABLE, 409);
const alreadyReplaced = () => new BusinessError('Tidak dijalankan: permintaan itu sudah digantikan yang lain. Cek dulu penggantinya: bila masih menunggu, ganti yang itu; bila ternyata tidak tercatat, kirim panggilan ini tanpa menggantikan.', APPROVAL_NOT_REPLACEABLE, 409);

/**
 * Closes the request a new request or call takes the place of; true when it did. One that was closed
 * without an effect needs nothing. Throws APPROVAL_NOT_REPLACEABLE when both could take effect: the old
 * one was approved, runs or ran (also one that was rejected, withdrawn or expired after that), or
 * something else already took its place (no error for `resent`, a new call that was submitted before).
 */
export async function closeReplacedInTx(tx: Tx, session: RequestSession, id: string, { resent }: { resent?: boolean } = {}): Promise<boolean> {
  const request = await ownRequest(tx, session, id);
  if (wasReplaced(request)) {
    if (resent) return false;
    throw alreadyReplaced();
  }
  if (![...OPEN, ...CLOSED].includes(request.status)) throw notReplaceable();
  const ran = await earlierRunInTx(tx, request);
  if (ran) throw alreadyRan(ran);
  if (request.status === WITHDRAWN && request.notes === REPLACEMENT_REFUSED_NOTE) {
    const { count } = await tx.approvalRequest.updateMany({ where: { id, status: WITHDRAWN, notes: REPLACEMENT_REFUSED_NOTE }, data: { notes: REPLACED_NOTE } });
    if (count !== 1) throw alreadyReplaced();
    return true;
  }
  if (CLOSED.includes(request.status)) return false;
  await closeInTx(tx, request, session, REPLACED_NOTE);
  await recordRequestEvent(tx, id, 'permintaan.diganti');
  return true;
}

/** The call that took the place of this request was surely refused, so a corrected one may take it. The request stays closed. */
export async function allowReplacementAgain(db: Pick<Tx, 'approvalRequest'>, id: string): Promise<void> {
  await db.approvalRequest.updateMany({ where: { id, status: WITHDRAWN, notes: REPLACED_NOTE }, data: { notes: REPLACEMENT_REFUSED_NOTE } });
}
