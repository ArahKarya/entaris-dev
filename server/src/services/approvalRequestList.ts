// The rows of GET /approvals/requests, and what GET /approvals/requests/:id adds to its row.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { hashArgs } from '../mcp/callLog';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, CONFIRM_SELF_HOURS } from '../mcp/constants';

type Db = Prisma.TransactionClient | typeof prisma;

const SHOWN = 100;
const people = {
  requester: { select: { fullName: true, role: true } },
  approver: { select: { fullName: true } },
  rejecter: { select: { fullName: true } },
} as const;

/**
 * The newest requests, by status. One whose requester did not press Jalankan in time (confirm_mode,
 * mcp/ownConfirm.ts) stays Pending but waits for nobody: such rows only fill what the others leave.
 */
export async function listApprovalRequests(db: Db, where: Prisma.ApprovalRequestWhereInput, now: Date = new Date()) {
  const rows = (part: Prisma.ApprovalRequestWhereInput, take: number) =>
    db.approvalRequest.findMany({ where: { AND: [where, part] }, include: people, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take });
  const found = await rows({ OR: [{ status: { not: 'Pending' } }, { expiresAt: null }, { expiresAt: { gt: now } }] }, SHOWN);
  const left = SHOWN - found.length;
  return left > 0 ? [...found, ...(await rows({ status: 'Pending', expiresAt: { lte: now } }, left))] : found;
}

/** An identical request of AIRA for the same person, whoever decides it: the one a press would repeat. */
export interface SameRequest { id: string; status: string; at: Date; documentNumber: string | null }

/** Most telling first: what may be, or is, recorded before what only waits as well. */
const SAME_STATUSES = [AI_TOOL_NEEDS_CHECK, AI_TOOL_EXECUTING, 'Approved', 'Pending'];

type OwnRow = Pick<ApprovalRequest, 'id' | 'status' | 'requestedBy' | 'documentType' | 'confirmMode' | 'expiresAt' | 'payload'>;
const callOf = (r: Pick<OwnRow, 'requestedBy' | 'documentType' | 'payload'>): string =>
  JSON.stringify([r.requestedBy, r.documentType, hashArgs((r.payload as { args?: unknown } | null)?.args)]);

/**
 * `sameRequest` of each row that waits for its requester's press on Jalankan: a request with the same
 * tool and arguments that waits too, may have been recorded, or ran in the last CONFIRM_SELF_HOURS.
 * Only shown, never refused: two equal transactions can both be meant.
 */
export async function readSameRequests(db: Db, rows: readonly OwnRow[], now: Date = new Date()): Promise<(id: string) => { sameRequest?: SameRequest }> {
  const waiting = rows.filter((r) => r.confirmMode && r.status === 'Pending' && r.expiresAt && r.expiresAt > now);
  if (waiting.length === 0) return () => ({});
  const others = await db.approvalRequest.findMany({
    where: {
      requestedBy: { in: [...new Set(waiting.map((r) => r.requestedBy))] }, documentType: { in: [...new Set(waiting.map((r) => r.documentType))] },
      OR: [
        { status: { in: [AI_TOOL_NEEDS_CHECK, AI_TOOL_EXECUTING] } },
        { status: 'Approved', decidedAt: { gte: new Date(now.getTime() - CONFIRM_SELF_HOURS * 3_600_000) } },
        { status: 'Pending', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    select: { id: true, status: true, requestedBy: true, documentType: true, documentNumber: true, payload: true, createdAt: true, decidedAt: true },
    orderBy: { createdAt: 'desc' },
  });
  const calls = others.map((o) => ({ ...o, call: callOf(o) }));
  const found = new Map(waiting.map((row) => {
    const call = callOf(row);
    const same = calls.filter((o) => o.id !== row.id && o.call === call);
    const [first] = SAME_STATUSES.flatMap((status) => same.filter((o) => o.status === status));
    return [row.id, first && { id: first.id, status: first.status, at: first.decidedAt ?? first.createdAt, documentNumber: first.documentNumber }];
  }));
  return (id) => { const sameRequest = found.get(id); return sameRequest ? { sameRequest } : {}; };
}
