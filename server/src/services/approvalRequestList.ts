// The rows of GET /approvals/requests.

import type { Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';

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
