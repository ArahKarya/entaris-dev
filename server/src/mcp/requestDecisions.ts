// Summaries of the tools that approve something else (requestFamilyTable.ts): a queued call only holds an
// id, and what is behind it can be sent back, changed and submitted again while the call waits. Its value
// stays `tidak_diketahui`, so these are still decided on the screen, but the approver reads the number and
// amount, and the approval counts only for the content that was there when it was asked for.

import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { GATED_LABELS } from '../services/approvalGate';
import { readRequestDocument } from '../services/approvalRequestDocument';
import { APPROVAL_STATUSES, canViewRequest, type PrStatus } from '../services/paymentRequestRules';
import { settlementStepFor } from '../services/paymentRequestSettlementRules';
import { paymentRequestViewer } from '../services/paymentRequestViewer';
import { hasCap } from '../services/permissionService';
import { isAiToolDocumentType } from './constants';
import { money, oneLine, paymentRequestContent, refused, sum, type FamilyInput, type ReaderInput } from './requestFamilies';
import type { BoundFamily, BoundSummary } from './requestFamilyTable';

const idOf = ({ args }: Pick<ReaderInput, 'args'>) => ({ where: { id: String(args.id) } });

/** The call behind a request of AIRA; a document request is its whole payload. A failed run adds its error to the first. */
function contentOf(documentType: string, payload: Prisma.JsonValue): unknown {
  if (!isAiToolDocumentType(documentType)) return payload;
  const { tool, args } = (payload ?? {}) as { tool?: unknown; args?: unknown };
  return [tool, args];
}

const approvalRequest: BoundFamily = {
  mayRead: async (input: FamilyInput) => {
    const request = await prisma.approvalRequest.findUnique({ ...idOf(input), select: { requestedBy: true } });
    if (request?.requestedBy !== input.requester.id && !(await hasCap(input.requester.role, 'approval.view_all'))) throw refused();
  },
  read: async (input): Promise<BoundSummary> => {
    const request = await prisma.approvalRequest.findUnique(idOf(input));
    // Only a request that waits can be approved; one that is submitted again later is another one.
    if (request?.status !== 'Pending') throw refused();
    const { documentType, documentId, documentNumber, amount, payload } = request;
    const ofAira = isAiToolDocumentType(documentType);
    const title = ofAira ? (payload as { confirm?: unknown } | null)?.confirm : documentNumber;
    return {
      state: 'tidak_diketahui',
      rujukan: [{
        jenis: ofAira ? 'Permintaan AIRA' : (GATED_LABELS as Record<string, string>)[documentType] ?? 'Pengajuan',
        nomor: oneLine(typeof title === 'string' && title ? title : `#${request.id.slice(0, 8)}`),
        ...(amount ? { jumlah: money(amount.toString()) } : {}),
      }],
      // A request without a payload approves the document as it stands.
      fixed: [contentOf(documentType, payload), request.contentHash, payload === null && documentId ? await readRequestDocument(prisma, documentType, documentId) : null],
    };
  },
};

async function mayReadPayment(input: FamilyInput): Promise<void> {
  const pr = await prisma.paymentRequest.findUnique(idOf(input));
  if (!pr || !canViewRequest(pr, await paymentRequestViewer({ userId: input.requester.id, role: input.requester.role }))) throw refused();
}

const attachmentsOf = (paymentRequestId: string, scope: 'REQUEST' | 'SETTLEMENT') =>
  prisma.paymentRequestAttachment.findMany({ where: { paymentRequestId, scope }, select: { id: true }, orderBy: { id: 'asc' } });

const paymentRequest: BoundFamily = {
  mayRead: mayReadPayment,
  read: async (input): Promise<BoundSummary> => {
    const pr = await prisma.paymentRequest.findUnique(idOf(input));
    if (!pr || !APPROVAL_STATUSES.includes(pr.status as PrStatus)) throw refused();
    return {
      state: 'tidak_diketahui',
      rujukan: [{ jenis: 'Pengajuan Pembayaran', nomor: pr.number, jumlah: money(pr.totalAmount.toString()) }],
      // The status names the step: an approval asked for one step does not count for the next.
      fixed: [pr.status, await paymentRequestContent(pr.id), await attachmentsOf(pr.id, 'REQUEST')],
    };
  },
};

const settlement: BoundFamily = {
  mayRead: mayReadPayment,
  read: async (input): Promise<BoundSummary> => {
    const pr = await prisma.paymentRequest.findUnique({ ...idOf(input), include: { settlementLines: { orderBy: [{ lineNo: 'asc' }, { id: 'asc' }] } } });
    if (!pr || pr.status !== 'PAID' || settlementStepFor(pr.settlementStatus) !== 'SUPERVISOR') throw refused();
    const spent = money(sum(pr.settlementLines.map((l) => l.amount.toString())));
    return {
      state: 'tidak_diketahui',
      rujukan: [{ jenis: 'Pengajuan Pembayaran', nomor: pr.number, jumlah: money(pr.totalAmount.toString()) }, { jenis: 'Pertanggungjawaban', nomor: pr.number, jumlah: spent }],
      fixed: [
        pr.settlementLines.map((l) => [l.description, money(l.amount.toString()), l.expenseDate, l.expenseAccountId]),
        await attachmentsOf(pr.id, 'SETTLEMENT'),
      ],
    };
  },
};

export const DECISION_FAMILIES: Readonly<Record<string, BoundFamily>> = {
  appr_approve: approvalRequest, payreq_approve: paymentRequest, payreq_settlement_approve: settlement,
};
