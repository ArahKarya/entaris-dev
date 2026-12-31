// Approval decisions shared by routes/approvals.ts and the Telegram buttons, so both paths
// stay consistent and idempotent.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { submitPurchaseInvoiceInTx } from './purchaseInvoiceSubmit';
import { PI_MATCH_APPROVAL_NOTE_REQUIRED } from './purchaseInvoiceMatch';
import { submitProductionRunInTx } from './productionRunSubmit';
import { invoiceReturn } from './salesReturnPlan';
import { submitSalesReturnInTx } from './salesReturnSubmit';
import { submitDeliveryOrderInTx } from './deliveryOrderSubmit';
import { submitPurchaseReturnInTx } from './purchaseReturnSubmit';
import { applyPurchaseOrderApprovalDecisionInTx } from './purchaseOrderSubmit';
import { CreatePurchaseInvoiceSchema, CreateProductionRunSchema, CreateSalesReturnSchema, CreateDeliveryOrderSchema, UpdateProductionRunSchema, RevisePurchaseInvoiceSchema, CreatePurchaseReturnSchema, CloseInvoiceRemainderSchema } from '../utils/schemas';
import { notifyApprovalFailed } from './approvalFailureNotice';
import { APPROVAL_HANDLERS } from './approvalHandlers';
import type { CreatedDoc } from './approvalHandlers/types';
import { GATED_LABELS } from './approvalGate';
import { handOnToDocument } from './requestAttachments';
import { editProductionRunInTx } from './productionRunEdit';
import { REVISION_PREVIEW_MISSING, revisePurchaseInvoiceInTx } from './purchaseInvoiceRevise';
import { NOT_POSTABLE, NOT_POSTABLE_CODE, markDraftPostedByApproval, recordDraftError, returnDraftToEditable } from './productionRunDraft';
import { isEditDocumentType, previewedInputVat, splitStoredPayload } from './approvalEditRequests';
import { comesBackAfterRevision } from './approvalResubmit';
import { noteOpnameRefused } from './inventory/opnameApproval';
import { OPNAME_REQUEST_TYPE } from './inventory/opnameRequests';
import { closeInvoiceRemainderInTx } from './arAdjustment';
import { isAiToolDocumentType, OUTCOME_UNCERTAIN } from '../mcp/constants';
import { STALE_STATUS } from '../utils/cancelClaim';
import { assertCanDecide, assertNotOwnConfirm, assertNotOwnTarget, assertPersonDecides, SELF_DECISION_AUDIT_ACTION, type CanDecideResult } from './approvalAuthority';
import { approvesSomethingElse } from './decisionTarget';
import { notifyRequester } from './approvalNotice';
import { isFromAgent } from './approvalOrigin';
import type { OriginWarning } from '../mcp/originState';
import type { EarlierRun } from '../mcp/requestFate';
import {
  APPROVAL_ALREADY_DECIDED, APPROVAL_BUSY, APPROVAL_BUSY_MESSAGE, claimApprovalDecision, closingNote, isDatabaseAnswer, isTransactionBusyError,
} from './approvalClaim';

/** `confirm`: the requester runs their own request (confirm_mode 'self', mcp/ownConfirm.ts). */
export type ApprovalAction = 'approve' | 'reject' | 'revise' | 'confirm';

export interface DecideApprovalInput {
  requestId: string;
  action: ApprovalAction;
  actorUserId: string;
  note?: string;
  /** `via` of the deciding session: 'mcp' for an agent (appr_approve and its kin), empty for a person. */
  via?: string;
  now?: Date;
}

export interface DecideApprovalResult {
  ok: boolean;
  status?: 'Approved' | 'Rejected' | 'NeedsRevision';
  docNumber?: string;
  documentType?: string;
  /** Revision asked of a type that cannot be sent in again: the request is closed, the requester makes a new one. */
  newRequestNeeded?: true;
  /** A closed AIRA request ran before, or may have: `message` says what that left, and nobody should send it in again. */
  alreadyRan?: true;
  /** With `alreadyRan`, or the part of an approved agent request that was not carried out (mcp/queue.ts). */
  message?: string;
  /** An AIRA request whose route made this request for the document: that one is still to be decided. */
  forwardedTo?: string;
  error?: string;
  /** BusinessError code of a failed execution (e.g. PERIOD_CLOSED); the request stays Pending. OUTCOME_UNCERTAIN: the COMMIT got no answer. */
  code?: string;
  /** What the approver should know about the agent request just approved (mcp/originState.ts). */
  originWarnings?: OriginWarning[];
}

type Tx = Prisma.TransactionClient;

// One transaction per decision: claim, document effects and the final request row commit together.
const DECISION_TX_TIMEOUT_MS = 30_000;

/**
 * Never throws. Idempotent: only Pending requests are processed, and the Pending → decided move is
 * an atomic claim inside the decision's transaction, so two decisions on one request (double click,
 * web + Telegram) never both take effect: the loser gets STALE_STATUS and nothing moves. Approve runs
 * the stored submit payload (effects happen only now); revise requires `note`, and closes a request
 * that cannot be resubmitted as Rejected (`newRequestNeeded`). An AIRA request that already ran is not
 * sent back to be made again: a person is refused (AIRA_REQUEST_ALREADY_RAN) and presses approve, which
 * replays that run; an agent's decision goes through and says so (`alreadyRan`). The requester is
 * notified after commit; a failure there no longer turns a committed decision into ok:false.
 * Who may decide is checked first (approvalAuthority.assertCanDecide): a refusal is ok:false with an
 * APPROVAL_* code that the route answers with 403.
 */
export async function decideApproval(input: DecideApprovalInput): Promise<DecideApprovalResult> {
  const { requestId, action, actorUserId } = input;
  const note = (input.note ?? '').trim();
  const progress = { committing: false };
  try {
    const request = await prisma.approvalRequest.findUnique({ where: { id: requestId } });
    if (!request) return { ok: false, error: 'Pengajuan tidak ditemukan.' };
    if (request.status !== 'Pending') return { ok: false, error: APPROVAL_ALREADY_DECIDED, code: STALE_STATUS };
    if (action === 'revise' && !note) return { ok: false, error: 'Alasan revisi wajib diisi.' };
    assertPersonDecides(request, input.via);
    // E7-R2: who may decide, before the AIRA branch, the claim and any document lock. The note is the
    // reason a super-admin gives to decide their own request.
    const decision = action === 'confirm'
      ? await mayConfirm(request, actorUserId, input.now ?? new Date())
      : await assertCanDecide(prisma, request, actorUserId, { reason: note, refuses: action !== 'approve' });
    // Plan step 13 §2.11: an agent that decides gets no refusal it did not have before.
    const target = action === 'approve' && input.via !== 'mcp' && approvesSomethingElse(request.documentType)
      ? await assertNotOwnTarget(prisma, request, actorUserId, { reason: note })
      : null;
    const selfDecisionReason = decision.selfDecisionReason ?? target?.selfDecisionReason;
    if (action === 'approve' || action === 'revise') assertNotOwnConfirm(request);
    const recordSelf = (status: string) => (selfDecisionReason
      ? afterDecision(() => recordSelfDecision(request, action, status, actorUserId, selfDecisionReason))
      : Promise.resolve());

    const runs = action === 'approve' || action === 'confirm';
    const originWarnings = runs ? await warningsBeforeApproval(request) : [];
    const told = originWarnings.length ? { originWarnings } : {};

    if (runs && isAiToolDocumentType(request.documentType)) {
      // Permintaan agen (MCP): jalankan panggilan tersimpan sebagai aktor asli lewat handler internal.
      const [{ approveQueuedToolCall }, { AIRA_NEEDS_CHECK }] = await Promise.all([import('../mcp/approve'), import('../mcp/needsCheck')]);
      const outcome = await approveQueuedToolCall(request, actorUserId, note);
      // An uncertain run may have posted under this self-approval, so it is audited as well.
      if (outcome.ok) await recordSelf('Approved');
      else if (outcome.code === AIRA_NEEDS_CHECK) await recordSelf('NeedsCheck');
      return outcome.ok ? { ...outcome, ...told } : outcome;
    }

    if (runs) {
      const createdDoc = await approveInTx(request, actorUserId, note, progress).catch(async (error: unknown) => {
        await keepDraftError(request, error);
        await tellAgentsRequester(request, error);
        throw error;
      });
      await recordSelf('Approved');
      await afterDecision(() => afterApprove(request, createdDoc, actorUserId));
      return { ok: true, status: 'Approved', docNumber: createdDoc?.number, documentType: request.documentType, ...told };
    }

    const ran = await earlierRunToTell(request, action, input.via);
    const decided = await rejectInTx(request, action, actorUserId, closingNote(note, ran), progress, !!ran);
    await recordSelf(decided.status);
    await afterDecision(() => afterReject(request, action, decided, actorUserId));
    return {
      ok: true, status: decided.status, documentType: request.documentType,
      ...(decided.newRequestNeeded ? { newRequestNeeded: true } : {}),
      ...(ran ? { alreadyRan: true, ...ran.closed } : {}),
    };
  } catch (error: any) {
    logger.error({ err: error, requestId, action }, 'decideApproval error');
    if (isTransactionBusyError(error)) return { ok: false, error: APPROVAL_BUSY_MESSAGE, code: APPROVAL_BUSY };
    if (progress.committing && !isDatabaseAnswer(error)) {
      return {
        ok: false, code: OUTCOME_UNCERTAIN,
        error: 'Koneksi terputus saat menyimpan, jadi hasil keputusan ini belum pasti. Muat ulang pengajuannya: bila statusnya sudah berubah, keputusan dan dokumennya tercatat; bila masih menunggu, belum tercatat.',
      };
    }
    const code = error instanceof BusinessError ? error.code : undefined;
    return { ok: false, error: error?.message || 'Gagal memproses keputusan persetujuan.', ...(code ? { code } : {}) };
  }
}

// The requester's own press takes the place of somebody else's decision. Loaded on demand like mcp/approve.
async function mayConfirm(request: ApprovalRequest, actorUserId: string, now: Date): Promise<CanDecideResult> {
  const { assertMayConfirm } = await import('../mcp/ownConfirm');
  await assertMayConfirm(request, actorUserId, now);
  return { selfDecisionReason: null };
}

// Throws a 409 while the option tahan_antrean_dicabut holds the request. Loaded on demand like mcp/approve.
async function warningsBeforeApproval(request: ApprovalRequest): Promise<OriginWarning[]> {
  if (!isFromAgent(request)) return [];
  const { assertMayApproveNow } = await import('../mcp/originState');
  return assertMayApproveNow(request);
}

// Read before the claim: a run in between ends Approved, or Pending with another payload, and either makes
// the claim fail. Loaded on demand like mcp/approve.
async function earlierRunToTell(request: ApprovalRequest, action: 'reject' | 'revise', via: string | undefined): Promise<EarlierRun | null> {
  if (!isAiToolDocumentType(request.documentType)) return null;
  const { AIRA_REQUEST_ALREADY_RAN, earlierRunOf } = await import('../mcp/requestFate');
  const ran = await earlierRunOf(request);
  // Plan step 13 §2.11: an agent that decides gets no refusal it did not have before.
  if (ran && action === 'revise' && via !== 'mcp') throw new BusinessError(ran.refusal.message, AIRA_REQUEST_ALREADY_RAN);
  return ran;
}

// Approve: claim → execute the document → store its id/number, all in one transaction.
// A failed execution rolls the claim back too, so the request stays Pending and can be approved again.
async function approveInTx(request: ApprovalRequest, actorUserId: string, note: string, progress: { committing: boolean }): Promise<CreatedDoc | null> {
  return prisma.$transaction(async (tx) => {
    await claimApprovalDecision(tx, request, {
      status: 'Approved',
      approvedBy: actorUserId,
      ...(note ? { notes: note } : {}),
      decidedAt: new Date(),
    });
    const createdDoc = await executeApprovedDocument(tx, request, actorUserId, note);
    if (createdDoc) {
      await tx.approvalRequest.update({
        where: { id: request.id },
        data: { documentId: createdDoc.id, documentNumber: createdDoc.number },
      });
    }
    progress.committing = true;
    return createdDoc;
  }, { timeout: DECISION_TX_TIMEOUT_MS });
}

// The reason a production run or a stock count could not be approved, on the draft its maker sees; the
// request keeps waiting. The transaction above has rolled back, so this is a write of its own.
async function keepDraftError(request: ApprovalRequest, error: unknown): Promise<void> {
  if (!(error instanceof BusinessError) || error.code === STALE_STATUS) return;
  const keep = request.documentType === 'ProductionRun' ? recordDraftError(prisma, { approvalRequestId: request.id }, error.message)
    : request.documentType === OPNAME_REQUEST_TYPE ? noteOpnameRefused(prisma, request, error.message) : null;
  await keep?.catch((err) => logger.error({ err, requestId: request.id }, 'decideApproval: reason not stored on the draft'));
}

// The same reason for the person whose agent asked for the document: nobody watches an agent's screen.
// Not told: a lost claim, and what the approver settles (a right they lack, the note the price match asks for).
async function tellAgentsRequester(request: ApprovalRequest, error: unknown): Promise<void> {
  if (!isFromAgent(request) || !(error instanceof BusinessError)) return;
  if (error.status === 403 || [STALE_STATUS, PI_MATCH_APPROVAL_NOTE_REQUIRED].includes(error.code ?? '')) return;
  await notifyApprovalFailed(request, `Pengajuan ${(GATED_LABELS as Record<string, string>)[request.documentType] ?? 'dokumen'}`, error.message);
}

// Document effects of an approval. null = status-only request (no payload, no PO).
async function executeApprovedDocument(
  tx: Tx, request: ApprovalRequest, actorUserId: string, note: string,
): Promise<CreatedDoc | null> {
  // PO: status-based pending (documentId set, no payload) → Draft → Submitted.
  if (request.documentType === 'PurchaseOrder' && request.documentId) {
    const po = await applyPurchaseOrderApprovalDecisionInTx(tx, request.documentId, 'approve', note);
    return { id: po.id, number: po.poNumber };
  }
  if (request.payload == null) return null;

  const creator = request.requestedBy;
  if (request.documentType === 'PurchaseInvoice') {
    const parsed = CreatePurchaseInvoiceSchema.safeParse(request.payload);
    if (!parsed.success) throw new Error('Payload invoice tidak valid: ' + parsed.error.issues[0]?.message);
    // The approval note is the reason for a price above the PO or over-billing (owner decision #7).
    const inv = await submitPurchaseInvoiceInTx(tx, parsed.data as any, creator, {
      matchApproved: { requestId: request.id, approverId: actorUserId, note },
    });
    return { id: inv.id, number: inv.invoiceNumber };
  }
  if (request.documentType === 'ProductionRun') {
    const parsed = CreateProductionRunSchema.safeParse(request.payload);
    if (!parsed.success) throw new Error('Payload produksi tidak valid: ' + parsed.error.issues[0]?.message);
    // The run is recorded under its requester; the rights the posting checks are the approver's
    // (owner decision #12: an ad-hoc cost line needs the approver to hold production.cost_adhoc).
    const run = await submitProductionRunInTx(tx, parsed.data as any, creator, { actingUserId: actorUserId });
    if (!run) throw new Error('Gagal membuat data produksi.');
    // Draft tertaut (bila ada) → Posted; antrian lama tanpa draft = no-op.
    await markDraftPostedByApproval(tx, request.id, { id: run.id, number: run.runNumber }, actorUserId);
    return { id: run.id, number: run.runNumber };
  }
  if (request.documentType === 'SalesReturn') {
    const parsed = CreateSalesReturnSchema.safeParse(request.payload);
    if (!parsed.success) throw new Error('Payload retur tidak valid: ' + parsed.error.issues[0]?.message);
    const ret = await submitSalesReturnInTx(tx, invoiceReturn(parsed.data), creator);
    if (!ret) throw new Error('Gagal membuat retur penjualan.');
    return { id: ret.id, number: ret.returnNumber };
  }
  if (request.documentType === 'PurchaseReturn') {
    const parsed = CreatePurchaseReturnSchema.safeParse(request.payload);
    if (!parsed.success) throw new Error('Payload retur pembelian tidak valid: ' + parsed.error.issues[0]?.message);
    // Values and limits are taken again from the source under its locks; a refusal keeps the request Pending.
    const ret = await submitPurchaseReturnInTx(tx, parsed.data, creator);
    return { id: ret.id, number: ret.returnNumber };
  }
  if (request.documentType === 'DeliveryOrder') {
    const parsed = CreateDeliveryOrderSchema.safeParse(request.payload);
    if (!parsed.success) throw new Error('Payload surat jalan tidak valid: ' + parsed.error.issues[0]?.message);
    // Disetujui = eksekusi dgn bypass stok minus (itu alasan masuk antrian).
    const doDoc = await submitDeliveryOrderInTx(tx, { ...parsed.data, allowNegativeStock: true } as any, creator);
    if (!doDoc) throw new Error('Gagal membuat surat jalan.');
    return { id: doDoc.id, number: doDoc.doNumber };
  }
  const handler = APPROVAL_HANDLERS[request.documentType];
  if (handler) return handler(tx, request, { actorUserId, note });
  if (isEditDocumentType(request.documentType)) {
    // Mutasi dokumen existing: payload = body asli + snapshot `_before` (dibuang).
    const targetId = request.documentId;
    if (!targetId) throw new Error('Pengajuan tidak memiliki dokumen target.');
    const { body } = splitStoredPayload(request.payload);
    if (request.documentType === 'ProductionRunEdit') {
      const parsed = UpdateProductionRunSchema.safeParse(body);
      if (!parsed.success) throw new Error('Payload ubah produksi tidak valid: ' + parsed.error.issues[0]?.message);
      const run = await editProductionRunInTx(tx, targetId, parsed.data, creator, { actingUserId: actorUserId });
      if (!run) throw new Error('Gagal mengedit data produksi.');
      return { id: run.id, number: run.runNumber };
    }
    if (request.documentType === 'SalesInvoiceCloseRemainder') {
      const parsed = CloseInvoiceRemainderSchema.safeParse(body);
      if (!parsed.success) throw new Error('Payload tutup sisa tidak valid: ' + parsed.error.issues[0]?.message);
      // Closed only at the outstanding the queue stored: a payment in between is refused
      // (AR_ADJUSTMENT_AMOUNT_CHANGED) and the request stays Pending.
      if (parsed.data.amount === undefined) throw new Error('Pengajuan tutup sisa tidak menyimpan jumlah sisa tagihan.');
      const closed = await closeInvoiceRemainderInTx(tx, targetId, parsed.data, creator);
      return { id: closed.invoice.id, number: closed.invoice.invoiceNumber };
    }
    const parsed = RevisePurchaseInvoiceSchema.safeParse(body);
    if (!parsed.success) throw new Error('Payload revisi harga tidak valid: ' + parsed.error.issues[0]?.message);
    // Posted only at the total the approver saw (owner decision #14): a request queued before the
    // preview was stored has none and is sent again.
    if (parsed.data.previewTotalDelta == null) {
      throw new BusinessError(
        'Pengajuan revisi harga ini dibuat sebelum sistem menyimpan pratinjau selisihnya. Tolak pengajuan ini dan minta pengaju mengajukan ulang.',
        REVISION_PREVIEW_MISSING,
      );
    }
    // A request stored before PR-8.P9 has no previewToCredit: its preview could not make a credit.
    const inv = await revisePurchaseInvoiceInTx(tx, {
      invoiceId: targetId, lines: parsed.data.lines, reason: parsed.data.reason, expectedTotalDelta: parsed.data.previewTotalDelta,
      expectedToCredit: parsed.data.previewToCredit ?? 0, expectedToInputVat: previewedInputVat(body),
    }, creator);
    if (!inv) throw new Error('Gagal merevisi harga invoice.');
    return { id: inv.id, number: inv.invoiceNumber };
  }
  throw new Error('Tipe dokumen tidak didukung untuk eksekusi: ' + request.documentType);
}

type RejectOutcome = { status: 'Rejected' | 'NeedsRevision'; draftReturned: boolean; newRequestNeeded: boolean; note: string };

// Reject / minta-revisi in one transaction: claim, then a PO goes back to Draft and a linked
// production draft back to Draft (with the note) so it can be fixed and posted again.
// Revise on a draft-linked request is final (Rejected): the draft is the edit surface. So it is on a
// type that cannot be resubmitted: the requester makes a new request.
async function rejectInTx(
  request: ApprovalRequest, action: 'reject' | 'revise', actorUserId: string, note: string, progress: { committing: boolean }, ranBefore: boolean,
): Promise<RejectOutcome> {
  return prisma.$transaction(async (tx) => {
    // Read before the claim: the only other writer of a linked draft is a decision on this same
    // request, and that one loses the claim.
    const hasDraft = request.documentType === 'ProductionRun'
      && (await tx.productionRunDraft.count({ where: { approvalRequestId: request.id, status: 'PendingApproval' } })) > 0;
    const closes = action === 'revise' && !comesBackAfterRevision(request.documentType);
    const status = action === 'reject' || hasDraft || closes ? 'Rejected' : 'NeedsRevision';
    // So that its requester's agent is still told to send the corrected call (mcp/nextSteps.ts).
    const sentBack = closes && !ranBefore && isAiToolDocumentType(request.documentType);
    await claimApprovalDecision(tx, request, {
      status,
      ...(sentBack ? { payload: { ...(request.payload as Prisma.JsonObject | null), dimintaRevisi: true } } : {}),
      rejectedBy: actorUserId, // NeedsRevision: reuse kolom utk catat siapa minta revisi
      ...(note ? { notes: note } : {}),
      decidedAt: new Date(),
    });
    if (request.documentType === 'PurchaseOrder' && request.documentId) {
      await applyPurchaseOrderApprovalDecisionInTx(tx, request.documentId, action, note);
    }
    if (hasDraft) {
      const returned = await returnDraftToEditable(tx, request.id, note, action === 'reject' ? 'Ditolak' : 'Perlu revisi');
      if (!returned) throw new BusinessError(NOT_POSTABLE, NOT_POSTABLE_CODE);
    }
    progress.committing = true;
    return { status, draftReturned: hasDraft, newRequestNeeded: closes && !ranBefore, note };
  }, { timeout: DECISION_TX_TIMEOUT_MS });
}

// Post-commit work only logs on failure: the decision is already committed and must answer ok:true,
// otherwise the user retries and gets 'Pengajuan sudah diproses.'.
async function afterDecision(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (e) {
    logger.error(e, 'decideApproval: post-commit work failed (decision already committed)');
  }
}

// A super-admin decided their own request (owner decision #24): one audit_trail row with the reason,
// whichever way the decision came (web, Telegram, AIRA). Written after commit like the HTTP audit
// row, and fail-open the same way: afterDecision logs a failure.
async function recordSelfDecision(
  request: ApprovalRequest, action: ApprovalAction, status: string, actorUserId: string, reason: string,
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      userId: actorUserId,
      action: SELF_DECISION_AUDIT_ACTION,
      entityType: 'approvals',
      entityId: request.id,
      newValues: {
        decision: action, status, reason,
        documentType: request.documentType, documentNumber: request.documentNumber,
        amount: request.amount == null ? null : request.amount.toString(),
      },
    },
  });
  logger.warn({ requestId: request.id, actorUserId, action }, 'Approval decided by its own requester (super-admin with a reason)');
}

async function afterApprove(request: ApprovalRequest, createdDoc: CreatedDoc | null, actorUserId: string): Promise<void> {
  // Lampiran yang diunggah saat pengajuan → pindah ke dokumennya.
  if (createdDoc) await handOnToDocument(request, createdDoc.id);

  await notifyRequester(request, {
    type: 'approval_approved',
    title: 'Pengajuan Anda disetujui',
    message: createdDoc && isEditDocumentType(request.documentType)
      ? `Pengajuan disetujui. Perubahan pada ${createdDoc.number} telah diterapkan.`
      : createdDoc
      ? `Pengajuan disetujui. Dokumen ${createdDoc.number} telah dibuat.`
      : 'Pengajuan Anda telah disetujui.',
    metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType, documentId: createdDoc?.id },
  });
  logger.info({ requestId: request.id, documentType: request.documentType, createdDoc, approvedBy: actorUserId }, 'Approval approved + document executed');
}

function rejectedMessage(decided: RejectOutcome, action: 'reject' | 'revise'): string {
  const { note } = decided;
  if (decided.draftReturned) return `Pengajuan ${action === 'revise' ? 'perlu revisi' : 'ditolak'}: ${note || '-'}. Draft dikembalikan. Perbaiki lalu posting ulang.`;
  if (decided.newRequestNeeded) return `Pengajuan perlu diperbaiki: ${note}. Pengajuan ini ditutup; ajukan yang baru sesudah diperbaiki.`;
  return `Pengajuan ditolak: ${note || '-'}`;
}

async function afterReject(
  request: ApprovalRequest, action: 'reject' | 'revise', decided: RejectOutcome, actorUserId: string,
): Promise<void> {
  if (decided.status === 'Rejected') {
    await notifyRequester(request, {
      type: 'approval_rejected',
      title: 'Pengajuan ditolak',
      message: rejectedMessage(decided, action),
      metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType },
    });
    logger.info({ requestId: request.id, by: actorUserId }, 'Approval rejected');
    return;
  }
  await notifyRequester(request, {
    type: 'approval_revision',
    title: 'Pengajuan perlu revisi',
    message: `Pengajuan perlu revisi: ${decided.note}`,
    metadata: { kind: 'approval', requestId: request.id, documentType: request.documentType },
  });
  logger.info({ requestId: request.id, by: actorUserId }, 'Approval request-revision');
}
