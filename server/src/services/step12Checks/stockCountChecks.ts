// Checks of lane L4 (step 12): stock counts and production variance.
import { Prisma } from '@prisma/client';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import { OPNAME_REQUEST_TYPE } from '../inventory/opnameRequests';
import type { LaneChecks } from './types';

export const COUNTS_AWAITING_APPROVAL = 'counts-awaiting-approval';

/** The fields of a queued count this check reads (services/inventory/opnameApproval.ts). */
interface QueuedCount { date: string; draftId?: string }

/**
 * Counts of the year that wait for approval, or went back to who sent them: nothing of them is posted, and
 * after the close the approval is refused. One sent from a draft is left out: the draft stays open and is
 * listed by drafts-other.
 */
const countsAwaitingApproval: CloseCheck = {
  id: COUNTS_AWAITING_APPROVAL,
  severity: 'warn',
  async run(tx, { startDay, endDay }) {
    const requests = await tx.approvalRequest.findMany({
      where: { documentType: OPNAME_REQUEST_TYPE, status: { in: ['Pending', 'NeedsRevision'] } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, documentNumber: true, amount: true, payload: true },
    });
    const queued = requests
      .map(({ payload, ...request }) => ({ request, count: payload as unknown as QueuedCount }))
      .filter(({ count }) => !count.draftId && count.date >= startDay && count.date <= endDay);
    return {
      count: queued.length,
      items: queued.slice(0, CLOSE_CHECK_ITEM_LIMIT).map(({ request, count }) => ({
        key: `ApprovalRequest:${request.id}`, kind: 'ApprovalRequest', label: request.documentNumber ?? request.id, date: count.date, amount: (request.amount ?? new Prisma.Decimal(0)).toFixed(2),
      })),
    };
  },
};

export const stockCountChecks: LaneChecks = { yearClose: [countsAwaitingApproval], monthEnd: [] };
