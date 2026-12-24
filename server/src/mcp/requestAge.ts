// How long an `ai_tool:*` request waits, and whether a call asks for the same thing as one that was
// just made (plan step 13, PR-13.N2). Neither concerns a call that runs at once or an approval of a document.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK } from './constants';
import { HUMAN_ONLY_FIELD } from '../services/approvalAuthority';

export const REQUEST_DAYS = 7;

/** End of the wait that starts at `now`; stored as `payload.expiresAt`. */
export const waitsUntil = (now: Date = new Date()): string => new Date(now.getTime() + REQUEST_DAYS * 86_400_000).toISOString();

/** A request a person acted on that goes back to waiting gets the full time again; one without an end stays without. */
export const waitsAgain = (payload: { expiresAt?: unknown } | null | undefined): { expiresAt?: string } => (payload?.expiresAt ? { expiresAt: waitsUntil() } : {});

/** Whether the wait is over; a request without an end never is. */
export const isOverdue = (payload: unknown, now: Date): boolean => {
  const end = (payload as { expiresAt?: unknown } | null)?.expiresAt;
  return typeof end === 'string' && end <= now.toISOString();
};

const TWIN_MINUTES = 10;

export interface TwinQuery {
  requestedBy: string;
  documentType: string;
  args: Record<string, unknown>;
  /** Of what the arguments point at (mcp/requestSummary.ts): a draft changed meanwhile asks for something else. */
  contentHash: string | null;
  /** Maker of the schedule that calls: all schedules share one account. */
  scheduledBy: string | null;
  /** The request the call takes the place of is no twin of it. */
  replaces?: string;
  /** Only a person may decide the new request: one an agent may decide does not stand in for it. */
  heldBy?: string;
  now: Date;
}

/**
 * The person's identical request of the last minutes that may still take effect, or did. Concurrent
 * calls take turns here until their transaction ends, so of two at once the second finds the first.
 */
export async function findTwinInTx(tx: Prisma.TransactionClient, q: TwinQuery): Promise<ApprovalRequest | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aira_twin_request'), hashtext(${`${q.requestedBy}:${q.documentType}`}))`;
  const twins = await tx.approvalRequest.findMany({
    where: {
      requestedBy: q.requestedBy, documentType: q.documentType, scheduledBy: q.scheduledBy, contentHash: q.contentHash,
      confirmMode: null, // one its person presses does not stand in for one somebody else decides
      status: { in: ['Pending', AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, 'Approved'] },
      createdAt: { gte: new Date(q.now.getTime() - TWIN_MINUTES * 60_000) },
      payload: { path: ['args'], equals: q.args as Prisma.InputJsonObject },
      ...(q.replaces ? { id: { not: q.replaces } } : {}),
      ...(q.heldBy ? { AND: [{ payload: { path: [HUMAN_ONLY_FIELD], equals: q.heldBy } }] } : {}),
    },
    orderBy: { createdAt: 'desc' },
  });
  // One that still waits says more than one that was approved.
  return twins.find((t) => t.status !== 'Approved') ?? twins[0] ?? null;
}
