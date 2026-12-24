// GET /approvals/requests: what still waits for a person comes first, whatever its age, then the
// decided requests, newest first. Without `page` or `limit` the answer is the plain array it always
// was (the first page); with either it is the page contract of utils/listQuery.

import type { Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { AI_TOOL_NEEDS_CHECK } from '../mcp/constants';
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

/** One page of requests, waiting ones first. */
export async function listApprovalRequests(db: Db, where: Prisma.ApprovalRequestWhereInput, { skip, limit }: ListPaging) {
  const waiting: Prisma.ApprovalRequestWhereInput = { AND: [where, { status: { in: WAITING } }] };
  const settled: Prisma.ApprovalRequestWhereInput = { AND: [where, { status: { notIn: WAITING } }] };
  const waitingCount = await db.approvalRequest.count({ where: waiting });
  const first = skip < waitingCount
    ? await db.approvalRequest.findMany({ where: waiting, include: INCLUDE, omit: OMIT, orderBy: NEWEST_FIRST, skip, take: limit })
    : [];
  const room = limit - first.length;
  if (room === 0) return first.map(withoutEmptyState);
  const rest = await db.approvalRequest.findMany({ where: settled, include: INCLUDE, omit: OMIT, orderBy: NEWEST_FIRST, skip: Math.max(0, skip - waitingCount), take: room });
  return [...first, ...rest].map(withoutEmptyState);
}
