/**
 * A stock count of somebody without approval.bypass waits for approval (rule 25). It passes every check
 * before it is queued and again when it is approved: a stock that moved in between refuses the approval,
 * and the request keeps waiting. A draft stays open meanwhile, so it can be counted again.
 */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { CreateStockOpnameSchema } from '../../utils/schemas';
import { approvalsLink, queueApproval } from '../approvalGate';
import { notifyApprovers } from '../approvalNotice';
import { viaAiraNote, type RequestSession } from '../approvalOrigin';
import { checkedDraft, notePostingRefused, postOpnameDraft } from './opnameDraftPost';
import { closeDraftRequests, lockDraftRequests, OPNAME_REQUEST_TYPE, waitingRequest, type DraftRequestFields } from './opnameRequests';
import { checkOpnameInTx, submitOpnameInTx, type CheckedOpname } from './opnameSubmit';

type Tx = Prisma.TransactionClient;
type OpnameBody = Parameters<typeof submitOpnameInTx>[1];

/** Error code (409): this version of the draft already waits for approval. */
export const OPNAME_DRAFT_WAITING = 'OPNAME_DRAFT_WAITING';

/** What the approver is shown: the lines with a difference, as they would be posted now. */
function previewOf({ lines, items }: CheckedOpname) {
  return lines.filter((l) => !l.difference.isZero()).map((l) => ({
    itemId: l.itemId, itemName: items.get(l.itemId)!.name, unit: items.get(l.itemId)!.unit,
    systemStock: l.system.toString(), actualStock: String(l.actualStock), difference: l.difference.toString(),
    ratePct: l.limit.ratePct.toString(), limitQty: l.limit.limitQty.toString(), aboveQty: l.aboveQty.toString(),
    value: l.totalValue.toString(), reason: l.reason,
  }));
}

async function queue(tx: Tx, body: OpnameBody, checked: CheckedOpname, session: RequestSession, draft?: DraftRequestFields & { draftNumber: string }) {
  const warehouse = await tx.warehouse.findUniqueOrThrow({ where: { id: body.warehouseId }, select: { name: true } });
  const owner = body.ownerPartyId ? await tx.party.findUniqueOrThrow({ where: { id: body.ownerPartyId }, select: { name: true } }) : null;
  const amount = checked.lines.reduce((sum, l) => sum.plus(l.totalValue), new Decimal(0));
  return queueApproval(tx, {
    documentType: OPNAME_REQUEST_TYPE,
    payload: {
      ...body, ...(draft && { draftId: draft.draftId, versi: draft.versi }),
      _preview: { warehouseName: warehouse.name, ...(owner && { ownerName: owner.name }), countedLines: checked.lines.length, lines: previewOf(checked) },
    },
    amount: amount.toNumber(),
    requestedBy: session.userId,
    session,
    label: `(menunggu approval) Stok Opname ${draft ? `${draft.draftNumber} ` : ''}${warehouse.name}${owner ? ` titipan ${owner.name}` : ''} ${body.date}`,
  });
}

/** Queues a count typed in one go. */
export async function queueOpnameInTx(tx: Tx, body: OpnameBody, session: RequestSession): Promise<ApprovalRequest> {
  return queue(tx, body, await checkOpnameInTx(tx, body, session.userId), session);
}

/** Queues version `versi` of an open draft, and closes a request for an earlier version of it. */
export async function queueOpnameDraftInTx(tx: Tx, draftId: string, versi: number, session: RequestSession): Promise<ApprovalRequest> {
  await lockDraftRequests(tx, draftId);
  const { draftNumber, body, checked } = await checkedDraft(tx, draftId, versi, session.userId);
  if (await waitingRequest(tx, { draftId, versi })) {
    throw new BusinessError(`Draft opname ${draftNumber} versi ${versi} sudah menunggu persetujuan.`, OPNAME_DRAFT_WAITING, 409);
  }
  await closeDraftRequests(tx, draftId, { userId: session.userId, note: 'Diganti dengan versi draft yang lebih baru.' });
  return queue(tx, body, checked, session, { draftId, versi, draftNumber });
}

/** Tells the approvers, after the commit, and builds the 202 answer. */
export async function opnameQueued(db: Pick<Tx, 'user'>, request: ApprovalRequest, session: RequestSession) {
  const requester = await db.user.findUnique({ where: { id: session.userId }, select: { fullName: true } });
  const link = approvalsLink(request.id);
  await notifyApprovers(request, {
    title: '🔔 Persetujuan: Stok Opname',
    message: `Stok opname dengan nilai selisih Rp ${Number(request.amount).toLocaleString('id-ID')} dari ${requester?.fullName ?? 'staf'}${viaAiraNote(session)} menunggu persetujuan Anda.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
  });
  return { pendingApproval: true, request, message: 'Stok opname menunggu persetujuan sebelum diposting.' };
}

/** Keeps on the draft of a request why its approval was refused; a count typed in one go has none. */
export async function noteOpnameRefused(db: Tx, request: ApprovalRequest, reason: string): Promise<void> {
  const { draftId, versi } = request.payload as unknown as Partial<DraftRequestFields>;
  if (draftId && versi) await notePostingRefused(db, draftId, versi, reason);
}

/** Posts the count of an approved request under its requester. */
export async function postApprovedOpname(tx: Tx, request: ApprovalRequest): Promise<{ id: string; number: string }> {
  const parsed = CreateStockOpnameSchema.safeParse(request.payload);
  if (!parsed.success) throw new BusinessError(`Data stok opname di pengajuan ini tidak valid: ${parsed.error.issues[0]?.message}`);
  const { draftId, versi } = request.payload as unknown as Partial<DraftRequestFields>;
  const opname = draftId && versi
    ? await postOpnameDraft(tx, draftId, versi, request.requestedBy)
    : (await submitOpnameInTx(tx, parsed.data, request.requestedBy))!;
  return { id: opname.id, number: opname.opnameNumber };
}
