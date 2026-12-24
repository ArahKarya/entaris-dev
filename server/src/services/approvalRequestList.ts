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
