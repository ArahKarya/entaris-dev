// How long an `ai_tool:*` request waits, and whether a call asks for the same thing as one that was
// just made (plan step 13, PR-13.N2). Neither concerns a call that runs at once or an approval of a document.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { HUMAN_ONLY_FIELD } from '../services/approvalAuthority';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK } from './constants';
import { readOriginStates } from './originState';
import type { EarlierRun } from './requestFate';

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
  /** Maker of the schedule that calls: all schedules share one account. */
  scheduledBy: string | null;
  /** The request the call takes the place of is no twin of it. */
  replaces?: string;
  /** Ids nobody can approve now (findHeldRequests): they do not answer. */
  held: readonly string[];
  /** Only a person may decide the new request: one an agent may decide does not stand in for it. */
  heldBy?: string;
  /** Whether a waiting request can still be carried out as this call would be. One that cannot is no twin, unless it already ran. */
  stillValid: (request: ApprovalRequest) => boolean;
  now: Date;
}

const twinsSince = (now: Date): Date => new Date(now.getTime() - TWIN_MINUTES * 60_000);

/**
 * The person's waiting requests of the last minutes to this tool that came through another token and
 * cannot be approved now, for instance because that token was revoked (mcp/originState.ts). One that
 * already ran is left out: it still answers, because a new one would record it twice. Read before the
 * transaction of findTwinInTx: it takes connections of its own.
 */
export async function findHeldRequests(q: Pick<TwinQuery, 'requestedBy' | 'documentType' | 'now'> & { tokenId?: string }): Promise<string[]> {
  const waiting = await prisma.approvalRequest.findMany({
    where: { requestedBy: q.requestedBy, documentType: q.documentType, status: 'Pending', confirmMode: null, createdAt: { gte: twinsSince(q.now) } },
  });
  const others = waiting.filter((r) => r.mcpTokenId !== (q.tokenId ?? null));
  if (others.length === 0) return [];
  const stateOf = await readOriginStates(others);
  const held = others.filter((r) => stateOf(r.id).originHeld);
  const runs = await Promise.all(held.map((r) => runOfWaiting(r)));
  return held.filter((_, i) => !runs[i]).map((r) => r.id);
}

/** The run a waiting request already had (mcp/requestFate.ts, loaded on demand: it imports queue.ts, which imports this file). */
export async function runOfWaiting(request: ApprovalRequest, db?: Prisma.TransactionClient): Promise<EarlierRun | null> {
  if (request.status !== 'Pending') return null;
  const { earlierRunOf } = await import('./requestFate');
  return earlierRunOf(request, db);
}

export interface Twins {
  /** Answers for the call, or was approved a moment ago. */
  twin: ApprovalRequest | null;
  /** Identical too, but one of `held`. */
  heldTwin: ApprovalRequest | null;
}

/**
 * The person's identical request of the last minutes that may still take effect, or did. Concurrent
 * calls take turns here until their transaction ends, so of two at once the second finds the first.
 */
export async function findTwinInTx(tx: Prisma.TransactionClient, q: TwinQuery): Promise<Twins> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aira_twin_request'), hashtext(${`${q.requestedBy}:${q.documentType}`}))`;
  const found = await tx.approvalRequest.findMany({
    where: {
      requestedBy: q.requestedBy, documentType: q.documentType, scheduledBy: q.scheduledBy,
      confirmMode: null, // one its person presses does not stand in for one somebody else decides
      status: { in: ['Pending', AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, 'Approved'] },
      createdAt: { gte: twinsSince(q.now) },
      payload: { path: ['args'], equals: q.args as Prisma.InputJsonObject },
      ...(q.replaces ? { id: { not: q.replaces } } : {}),
      ...(q.heldBy ? { AND: [{ payload: { path: [HUMAN_ONLY_FIELD], equals: q.heldBy } }] } : {}),
    },
    orderBy: { createdAt: 'desc' },
  });
  const outdated = found.filter((t) => t.status === 'Pending' && !q.stillValid(t));
  const dead = new Set<string>();
  for (const t of outdated) if (!(await runOfWaiting(t, tx))) dead.add(t.id);
  const twins = found.filter((t) => !dead.has(t.id));
  // One that still waits says more than one that was approved.
  const usable = twins.filter((t) => !q.held.includes(t.id));
  return {
    twin: usable.find((t) => t.status !== 'Approved') ?? usable[0] ?? null,
    heldTwin: twins.find((t) => q.held.includes(t.id)) ?? null,
  };
}
