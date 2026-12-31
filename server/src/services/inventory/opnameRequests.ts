/** The approval requests that ask to post a stock count draft. They name the draft and its version in the payload. */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import { claimApprovalDecision, WITHDRAW_AUDIT_ACTION } from '../approvalClaim';
import type { GatedDocumentType } from '../approvalGate';

type Tx = Prisma.TransactionClient;

export const OPNAME_REQUEST_TYPE = 'StockOpname' satisfies GatedDocumentType;

export interface DraftRequestFields { draftId: string; versi: number }

const versionOf = ({ payload }: Pick<ApprovalRequest, 'payload'>): number => (payload as unknown as DraftRequestFields).versi;

const forDraft = (draftId: string): Prisma.ApprovalRequestWhereInput => ({ documentType: OPNAME_REQUEST_TYPE, payload: { path: ['draftId'], equals: draftId } });

/** The request that waits to post version `versi` of the draft. */
export async function waitingRequest(tx: Tx, { draftId, versi }: DraftRequestFields): Promise<ApprovalRequest | undefined> {
  const waiting = await tx.approvalRequest.findMany({ where: { ...forDraft(draftId), status: 'Pending' } });
  return waiting.find((r) => versionOf(r) === versi);
}

/**
 * Locks what waits for the draft. Whoever posts, queues or discards a draft calls it before the first write
 * on the draft: an approval holds its request before it takes the draft, so the other order can deadlock.
 */
export async function lockDraftRequests(tx: Tx, draftId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM approval_requests
     WHERE document_type = ${OPNAME_REQUEST_TYPE} AND status = 'Pending' AND payload->>'draftId' = ${draftId}
     ORDER BY id FOR UPDATE`;
}

/** Closes what still waits for the draft: another version was sent, or the draft was posted or discarded, so none of it could be posted. */
export async function closeDraftRequests(tx: Tx, draftId: string, { userId, note }: { userId: string; note: string }): Promise<void> {
  const waiting = await tx.approvalRequest.findMany({ where: { ...forDraft(draftId), status: 'Pending' } });
  for (const request of waiting) {
    await claimApprovalDecision(tx, request, { status: 'Withdrawn', decidedAt: new Date(), notes: note });
    await tx.auditLog.create({
      data: {
        userId, action: WITHDRAW_AUDIT_ACTION, entityType: 'approvals', entityId: request.id,
        oldValues: { status: 'Pending' }, newValues: { status: 'Withdrawn', note, documentType: request.documentType, documentNumber: request.documentNumber },
      },
    });
  }
}

export interface DraftRequestView { id: string; status: string; versi: number; notes: string | null; createdAt: Date }

/** The latest request of each draft, for its list and page. */
export async function latestRequests(db: Tx, draftIds: readonly string[]): Promise<Map<string, DraftRequestView>> {
  if (draftIds.length === 0) return new Map();
  const rows = await db.approvalRequest.findMany({
    where: { OR: draftIds.map(forDraft) }, orderBy: { createdAt: 'asc' },
    select: { id: true, status: true, notes: true, createdAt: true, payload: true },
  });
  return new Map(rows.map(({ payload, ...r }) => [(payload as unknown as DraftRequestFields).draftId, { ...r, versi: versionOf({ payload }) }]));
}
