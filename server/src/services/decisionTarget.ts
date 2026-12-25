// What an approved AIRA request would itself decide on. An agent of level Standar may ask for
// `appr_approve` or `payreq_approve`: whoever approves that request makes the inner decision, although it
// is recorded under the person the agent worked for. So the ban on deciding one's own request also counts
// for the request behind it (approvalAuthority.assertNotOwnTarget and approversOf).

import type { ApprovalRequest, Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX } from '../mcp/constants';

type Db = Prisma.TransactionClient | typeof prisma;
type Decision = Pick<ApprovalRequest, 'documentType' | 'payload'>;

const APPROVES_REQUEST = `${AI_TOOL_DOC_PREFIX}appr_approve`;
/** Tools whose route refuses the requester of the payment request, a super-admin too (paymentRequestRules.ts). */
const APPROVES_PAYMENT_REQUEST: ReadonlySet<string> = new Set(['payreq_approve', 'payreq_settlement_approve'].map((tool) => `${AI_TOOL_DOC_PREFIX}${tool}`));

/** Somebody whose own request would be decided. */
export interface TargetMaker {
  userId: string;
  /** How: `requester` may still decide as a super-admin with a reason, `schedule` and `payment` never. */
  as: 'requester' | 'schedule' | 'payment';
}

export const approvesSomethingElse = (documentType: string): boolean => documentType === APPROVES_REQUEST || APPROVES_PAYMENT_REQUEST.has(documentType);

function targetId(payload: Prisma.JsonValue | null): string | undefined {
  const args = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.args : undefined;
  const id = args && typeof args === 'object' && !Array.isArray(args) ? args.id : undefined;
  return typeof id === 'string' ? id : undefined;
}

/** Everybody behind what `request` decides on, also when that is again a request to approve something. */
export async function targetMakers(db: Db, request: Decision): Promise<TargetMaker[]> {
  const makers: TargetMaker[] = [];
  const seen = new Set<string>();
  let current: Decision | null = request;
  while (current && approvesSomethingElse(current.documentType)) {
    const id = targetId(current.payload);
    if (!id || seen.has(id)) break;
    seen.add(id);
    if (APPROVES_PAYMENT_REQUEST.has(current.documentType)) {
      const paid = await db.paymentRequest.findUnique({ where: { id }, select: { requesterId: true } });
      if (paid) makers.push({ userId: paid.requesterId, as: 'payment' });
      break;
    }
    const inner: (Decision & Pick<ApprovalRequest, 'requestedBy' | 'scheduledBy'>) | null = await db.approvalRequest.findUnique({
      where: { id }, select: { requestedBy: true, scheduledBy: true, documentType: true, payload: true },
    });
    if (inner) makers.push({ userId: inner.requestedBy, as: 'requester' }, ...(inner.scheduledBy ? [{ userId: inner.scheduledBy, as: 'schedule' as const }] : []));
    current = inner;
  }
  return makers;
}
