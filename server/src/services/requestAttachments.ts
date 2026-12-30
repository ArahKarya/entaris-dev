/**
 * Files attached to an approval request follow it: to the document its approval made or changed, or to
 * the request for the document that an AIRA request was passed on as. A request without such a document
 * (master data, a draft posted as several journals) keeps its files, readable on the request.
 */
import type { ApprovalRequest } from '@prisma/client';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { checkAttachmentAccess, type AttachmentRefType } from './attachmentAccess';
import { moveAttachments, referenceExists, type AttachmentRef } from './transactionAttachments';

/** approval_requests.document_type of a document request -> what it makes or changes. */
const REQUESTED_DOCUMENTS: Readonly<Record<string, AttachmentRefType>> = {
  PurchaseInvoice: 'purchase_invoice',
  PurchaseInvoiceRevisePrice: 'purchase_invoice',
  PurchaseOrder: 'purchase_order',
  PurchaseReturn: 'purchase_return',
  SalesReturn: 'sales_return',
  SalesInvoiceCloseRemainder: 'sales_invoice',
  DeliveryOrder: 'delivery_order',
  DeliveryOrderCloseRemainder: 'delivery_order',
  ProductionRun: 'production_run',
  ProductionRunEdit: 'production_run',
};

/** A request that was approved in the meantime has handed its own files on already. */
async function whereNow(to: AttachmentRef): Promise<AttachmentRef> {
  if (to.type !== 'approval_request') return to;
  const next = await prisma.approvalRequest.findUnique({ where: { id: to.id }, select: { status: true, documentType: true, documentId: true } });
  const type = next && REQUESTED_DOCUMENTS[next.documentType];
  return next?.status === 'Approved' && type && next.documentId ? { type, id: next.documentId } : to;
}

/** Best effort after the decision is committed: files that cannot move stay on the request. */
async function handOn(requestId: string, find: () => Promise<AttachmentRef | null>): Promise<void> {
  try {
    const to = await find();
    if (!to) return;
    const n = await moveAttachments(prisma, { type: 'approval_request', id: requestId }, to);
    if (n > 0) logger.info({ requestId, to, n }, 'Approval attachments moved to document');
  } catch (err) {
    logger.error({ err, requestId }, 'Gagal memindahkan lampiran pengajuan ke dokumen');
  }
}

/**
 * May the requester attach files to `to` now? A request without a payload is about a document that
 * exists, and POST /approvals/requests lets anyone with approvals edit make one, also for a document
 * they have no right to. One with a payload came from the route of its document, which checked that right.
 */
async function requesterMayAttach(request: Pick<ApprovalRequest, 'payload' | 'requestedBy'>, to: AttachmentRef): Promise<boolean> {
  if (request.payload !== null) return true;
  const requester = await prisma.user.findUnique({ where: { id: request.requestedBy }, select: { id: true, role: true } });
  return !!requester && (await checkAttachmentAccess({ userId: requester.id, role: requester.role }, to.type, to.id, 'edit')).ok;
}

/** After a document request was approved: its files go to the document, if its requester may attach there. */
export const handOnToDocument = (request: Pick<ApprovalRequest, 'id' | 'documentType' | 'payload' | 'requestedBy'>, documentId: string): Promise<void> =>
  handOn(request.id, async () => {
    const type = REQUESTED_DOCUMENTS[request.documentType];
    const to = type && { type, id: documentId };
    return to && (await requesterMayAttach(request, to)) ? to : null;
  });

/** After an AIRA request ran, or was found to have run: `find` names what it ended in (mcp/requestDocument.ts). */
export const handOnFromCall = (requestId: string, find: () => AttachmentRef | null): Promise<void> =>
  handOn(requestId, async () => {
    const to = find();
    return to && (await referenceExists(to.type, to.id)) ? whereNow(to) : null;
  });
