// The requests that came through one token and still wait (plan step 13, PR-13.N2), of every type:
// the AIRA queue and approvals of documents. Revoking a token leaves them waiting, as replacing a token
// is routine; whoever revokes one that leaked can reject them in the same step.

import { prisma } from '../lib/prisma';
import { decideApproval } from '../services/approvalDecision';
import { stillWaiting } from '../services/approvalOrigin';
import type { TokenPayload } from '../utils/auth';

/** Waiting requests per token id; a token without any is left out. */
export async function waitingRequestsByToken(tokenIds: string[], now: Date = new Date()): Promise<Map<string, number>> {
  if (tokenIds.length === 0) return new Map();
  const counts = await prisma.approvalRequest.groupBy({ by: ['mcpTokenId'], where: { ...stillWaiting(now), mcpTokenId: { in: tokenIds } }, _count: { _all: true } });
  return new Map(counts.map((c) => [c.mcpTokenId!, c._count._all]));
}

export interface RejectedRequests {
  rejected: number;
  /** Still waiting, and why this person could not reject them. */
  failed: { id: string; error: string }[];
}

/** Rejects them one by one as this person, under the rules of any rejection (services/approvalAuthority.ts). */
export async function rejectRequestsOfToken(token: { id: string; name: string }, session: TokenPayload): Promise<RejectedRequests> {
  const waiting = await prisma.approvalRequest.findMany({ where: { ...stillWaiting(new Date()), mcpTokenId: token.id }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  const failed: RejectedRequests['failed'] = [];
  for (const { id } of waiting) {
    const done = await decideApproval({ requestId: id, action: 'reject', actorUserId: session.userId, via: session.via, note: `Token AIRA "${token.name}" dicabut.` });
    if (!done.ok) failed.push({ id, error: done.error ?? 'Gagal menolak.' });
  }
  return { rejected: waiting.length - failed.length, failed };
}
