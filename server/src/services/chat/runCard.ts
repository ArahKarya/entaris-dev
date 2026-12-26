// The Jalankan card of the chat panel (plan step 13 PR-13.C2b): a request that waits for its requester's
// own press (mcp/ownConfirm.ts), shown and run in the chat session it was made in. Unlike the Ya/Batal
// card (confirmCard.ts), which the engine enforces, everything here is read from the request itself.

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { CONFIRM_SELF } from '../../mcp/constants';
import { readOriginStates } from '../../mcp/originState';
import { requestTitle } from '../../mcp/requestTitle';
import type { Language } from '../../utils/language';
import type { QueuedToolPayload } from '../../mcp/queue';
import { decideApproval, type DecideApprovalResult } from '../approvalDecision';
import { readSameRequests } from '../approvalRequestList';

/**
 * The request, when `userId` made it from `sessionId`; null otherwise. The session is in the `ref` the
 * server gave the turn (turnPrepare.ts) and got back signed, so another session's card does not count.
 */
async function requestOfSession(userId: string, sessionId: string, requestId: string) {
  return prisma.approvalRequest.findFirst({
    where: {
      id: requestId, requestedBy: userId, confirmMode: CONFIRM_SELF, channel: 'panel', ref: { startsWith: `${sessionId}:` },
      requester: { chatSessions: { some: { id: sessionId } } },
    },
    include: { requester: { select: { fullName: true, role: true } } },
  });
}

/** What the card shows: the summary the server made (mcp/requestSummary.ts), without the raw arguments. */
export async function readRunCard(userId: string, sessionId: string, requestId: string, lang: Language = 'id') {
  const request = await requestOfSession(userId, sessionId, requestId);
  if (!request) return null;
  const [stateOf, sameOf] = await Promise.all([readOriginStates([request]), readSameRequests(prisma, [request])]);
  const { id, documentType, documentNumber, status, amount, amountState, requestedBy, requiredRole, requester, via, confirmMode, expiresAt } = request;
  return {
    id, documentType, documentNumber, status, amount, amountState, requestedBy, requiredRole, requester, via, confirmMode, expiresAt,
    payload: shownPayload(request, lang), ...stateOf(id), ...sameOf(id),
  };
}

function shownPayload(request: ApprovalRequest, lang: Language) {
  const payload = (request.payload ?? {}) as unknown as Partial<QueuedToolPayload> & { lastError?: string; lastErrorAt?: string };
  const { summary, lastError, lastErrorAt, result } = payload;
  return { confirm: requestTitle(payload, lang), summary, lastError, lastErrorAt, ...(result ? { result: { status: result.status, approvalId: result.approvalId } } : {}) };
}

/** The press; null when the request is not one of this session. `via` is that of the pressing session: an agent is refused. */
export async function pressRunCard(input: { userId: string; sessionId: string; requestId: string; via?: string }): Promise<DecideApprovalResult | null> {
  const request = await requestOfSession(input.userId, input.sessionId, input.requestId);
  return request && decideApproval({ requestId: request.id, action: 'confirm', actorUserId: input.userId, via: input.via });
}
