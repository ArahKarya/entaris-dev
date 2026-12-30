import type { ApprovalRequest, Prisma } from '@prisma/client';

export type CreatedDoc = { id: string; number: string };

/**
 * What an approval of one document type does, inside the transaction of the decision: a throw rolls the
 * decision back and the request stays Pending. `actorUserId` approves; `request.requestedBy` asked for it.
 */
export type ApprovalHandler = (
  tx: Prisma.TransactionClient, request: ApprovalRequest, decision: { actorUserId: string; note: string },
) => Promise<CreatedDoc>;
