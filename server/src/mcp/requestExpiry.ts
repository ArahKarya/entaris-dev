// An `ai_tool:*` request nobody decides closes after REQUEST_DAYS (plan step 13, PR-13.N2, #10b): what an
// agent asked for a week ago may no longer be what its person wants. Approvals of documents never expire,
// and neither does a request queued before this rule: it carries no `expiresAt` in its payload. One that
// ran before closes too, and its requester hears that instead of an advice to submit it again.

import type { ApprovalRequest } from '@prisma/client';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { claimApprovalDecision } from '../services/approvalClaim';
import { notifyRequester } from '../services/approvalNotice';
import { STALE_STATUS } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { AI_TOOL_DOC_PREFIX } from './constants';
import { requestSubject } from './docLabels';
import type { QueuedToolPayload } from './queue';
import { REQUEST_DAYS } from './requestAge';
import { earlierRunOf } from './requestFate';

const EXPIRED_NOTICE = 'approval_expired';

/** Closes a request whose time is over and tells its requester; false when it was decided meanwhile. */
export async function expireRequest(request: ApprovalRequest, now: Date): Promise<boolean> {
  // Read before the claim, which fails when a run in between changed the request.
  const ran = await earlierRunOf(request);
  try {
    await prisma.$transaction((tx) => claimApprovalDecision(tx, request, { status: 'Expired', decidedAt: now, ...(ran ? { notes: ran.closed.message } : {}) }));
  } catch (err) {
    // Decided, or tried again and so given more time, since it was read.
    if (err instanceof BusinessError && err.code === STALE_STATUS) return false;
    throw err;
  }
  const subject = await requestSubject(request.payload as unknown as QueuedToolPayload | null);
  await notifyRequester(request, {
    type: EXPIRED_NOTICE,
    title: 'Permintaan AIRA kedaluwarsa',
    message: ran
      ? `${subject} tidak diputus dalam ${REQUEST_DAYS} hari, jadi ditutup. ${ran.closed.message}`
      : `${subject} tidak diputus dalam ${REQUEST_DAYS} hari, jadi ditutup tanpa dijalankan. Ajukan lagi bila masih diperlukan.`,
    metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType },
  });
  return true;
}

/** Closes the requests whose time is over and tells their requesters. One that fails does not stop the others. */
export async function expireWaitingRequests(now: Date = new Date()): Promise<number> {
  const due = await prisma.approvalRequest.findMany({
    where: { status: 'Pending', documentType: { startsWith: AI_TOOL_DOC_PREFIX }, payload: { path: ['expiresAt'], lte: now.toISOString() } },
    orderBy: { createdAt: 'asc' },
  });
  let closed = 0;
  for (const request of due) {
    try {
      if (await expireRequest(request, now)) closed += 1;
    } catch (err) {
      logger.error({ err, requestId: request.id }, 'MCP: permintaan AIRA tidak bisa ditutup sebagai kedaluwarsa');
    }
  }
  return closed;
}
