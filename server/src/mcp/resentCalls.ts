// An `ai_tool:*` request sent back for revision before 13.A2 stays NeedsRevision for good (since then it
// is closed as Rejected): the corrected call makes a request or a document of its own. This looks for that
// one, so that reading the old request again never asks for the same transaction twice (plan step 13, PR-13.N1a).

import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX } from './constants';

/** What the person's agents sent to the same tool since. It may be another transaction: only its content tells. */
export interface Resent {
  /** Requests, newest first; at most two of each kind, enough to tell one from several. */
  requests: string[];
  /** A call ran without a request, or may have. */
  ran: boolean;
}

/** `error` callTool logs for a repeated key: the first answer was given again and nothing was sent. */
export const IDEMPOTENT_REPLAY = 'idempotent_replay';

export async function resentSince(request: { id: string; requestedBy: string; documentType: string; since: Date }): Promise<Resent> {
  const { id, requestedBy, documentType, since } = request;
  const createdAt = { gte: since };
  const calls = {
    actorUserId: requestedBy, tool: documentType.slice(AI_TOOL_DOC_PREFIX.length), createdAt,
    OR: [{ error: null }, { error: { not: IDEMPOTENT_REPLAY } }],
  } satisfies Prisma.McpCallLogWhereInput;
  const orderBy = { createdAt: 'desc' as const };
  const queued = await prisma.approvalRequest.findMany({ where: { id: { not: id }, requestedBy, documentType, createdAt }, orderBy, take: 2, select: { id: true } });
  // The route may have asked for approval of the document instead (202).
  const passedOn = await prisma.mcpCallLog.findMany({
    where: { ...calls, decision: 'allowed', approvalId: { not: null } }, orderBy, take: 2, select: { approvalId: true },
  });
  const ran = await prisma.mcpCallLog.findFirst({ where: { ...calls, decision: { in: ['allowed', 'uncertain', 'inflight'] }, approvalId: null }, select: { id: true } });
  return { requests: [...new Set([...queued.map((r) => r.id), ...passedOn.map((c) => c.approvalId!)])], ran: !!ran };
}
