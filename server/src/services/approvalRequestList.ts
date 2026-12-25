// GET /approvals/requests: what still waits for a person comes first, whatever its age, then the
// decided requests, newest first. One whose requester did not press Jalankan in time (confirm_mode,
// mcp/ownConfirm.ts) stays Pending but waits for nobody, so it comes last. Without `page` or `limit` the answer is the plain array it always
// was (the first page); with either it is the page contract of utils/listQuery. Also what
// GET /approvals/requests/:id adds to its row.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { hashArgs } from '../mcp/callLog';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, CONFIRM_SELF_HOURS } from '../mcp/constants';
import { startOfBusinessDay } from '../utils/businessDate';
import { firstString, parseDateParam, parseListPaging, type ListPaging } from '../utils/listQuery';

type Db = Prisma.TransactionClient | typeof prisma;

export const APPROVAL_LIST_LIMIT = 100;
/** Statuses only a person can move on. */
const WAITING = ['Pending', AI_TOOL_NEEDS_CHECK];

const INCLUDE = {
  requester: { select: { fullName: true, role: true } },
  approver: { select: { fullName: true } },
  rejecter: { select: { fullName: true } },
} satisfies Prisma.ApprovalRequestInclude;
/** A hundred rows only just fit the answer an agent gets (MAX_RESULT_CHARS), and nobody reads these in a list. */
const OMIT = { scheduledBy: true, contentHash: true } satisfies Prisma.ApprovalRequestOmit;
const NEWEST_FIRST = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.ApprovalRequestOrderByWithRelationInput[];

export type ApprovalRequestQuery =
  | { ok: true; where: Prisma.ApprovalRequestWhereInput; paging: ListPaging; paged: boolean }
  | { ok: false; error: string };

/** `ownOnly`: the viewer may not see other people's requests; `mine` asks for the same. */
export function parseApprovalRequestQuery(query: Record<string, unknown>, viewer: { userId: string; ownOnly: boolean }): ApprovalRequestQuery {
  const since = parseDateParam(query.sejak);
  if (since === null) return { ok: false, error: 'Parameter sejak harus tanggal YYYY-MM-DD.' };
  const status = firstString(query.status);
  const from = since === undefined ? undefined : { gte: startOfBusinessDay(since) };
  return {
    ok: true,
    where: {
      ...(status ? { status } : {}),
      ...(viewer.ownOnly || firstString(query.mine) === 'true' ? { requestedBy: viewer.userId } : {}),
      ...(from ? { OR: [{ createdAt: from }, { decidedAt: from }] } : {}),
    },
    paging: parseListPaging(query, { defaultLimit: APPROVAL_LIST_LIMIT, maxLimit: APPROVAL_LIST_LIMIT }),
    paged: firstString(query.page) !== undefined || firstString(query.limit) !== undefined,
  };
}

/** Only AIRA requests have it, and its name alone on every other row would push a hundred rows over that limit. */
const withoutEmptyState = <R extends { amountState: string | null }>({ amountState, ...row }: R) => ({ ...row, ...(amountState === null ? {} : { amountState }) });

/** One page of requests: waiting ones, decided ones, then those that expired without a press. */
export async function listApprovalRequests(db: Db, where: Prisma.ApprovalRequestWhereInput, { skip, limit }: ListPaging, now: Date = new Date()) {
  const parts: Prisma.ApprovalRequestWhereInput[] = [
    { OR: [{ status: 'Pending', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, { status: AI_TOOL_NEEDS_CHECK }] },
    { status: { notIn: WAITING } },
    { status: 'Pending', expiresAt: { lte: now } },
  ];
  const read = (part: Prisma.ApprovalRequestWhereInput, from: number, take: number) =>
    db.approvalRequest.findMany({ where: { AND: [where, part] }, include: INCLUDE, omit: OMIT, orderBy: NEWEST_FIRST, skip: from, take });
  const found: Awaited<ReturnType<typeof read>> = [];
  let before = 0; // rows of the parts already passed
  for (const part of parts) {
    if (found.length === limit) break;
    found.push(...(await read(part, Math.max(0, skip - before), limit - found.length)));
    before += await db.approvalRequest.count({ where: { AND: [where, part] } });
  }
  return found.map(withoutEmptyState);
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
