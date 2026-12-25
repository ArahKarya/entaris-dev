// AIRA requests whose execution ended without a certain answer (E7-R4). The loopback call timed out,
// lost its connection, got a 5xx, or the process restarted while it ran: the handler may have
// committed. The request then waits as NeedsCheck: approve, reject and revise refuse it (they claim
// from Pending only), and a person decides with resolve-check whether the call was recorded.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { STALE_STATUS } from '../utils/cancelClaim';
import { movingRequest, recordRequestEvent } from '../services/aira/eventOutbox';
import { notifyApprovers, notifyRequester } from '../services/approvalNotice';
import { approvalsLink } from '../services/approvalGate';
import { assertCanDecide, SELF_DECISION_AUDIT_ACTION } from '../services/approvalAuthority';
import { APPROVAL_ALREADY_DECIDED, approvalSnapshotWhere, claimApprovalDecision } from '../services/approvalClaim';
import { CLOSED_AS_RECORDED, recordFacts } from './callLog';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, approvalIdempotencyKey, isAiToolDocumentType } from './constants';
import { postedFacts } from './postedFacts';
import { pickRef, type QueuedToolPayload } from './queue';
import { waitsAgain } from './requestAge';
import { handOnRequestFiles } from './requestDocument';
import { documentRequestOf } from './resultFormat';

/** Approve answered with an uncertain execution: the request is now NeedsCheck. */
export const AIRA_NEEDS_CHECK = 'AIRA_NEEDS_CHECK';
/** resolve-check while this approval's run still holds its Idempotency-Key claim inflight. */
export const AIRA_EXECUTION_IN_FLIGHT = 'AIRA_EXECUTION_IN_FLIGHT';
/** belum_tercatat about a request its requester runs (confirm_mode) whose call is known to have been recorded. */
export const AIRA_ALREADY_RECORDED = 'AIRA_ALREADY_RECORDED';
/** Audit action of a resolve-check decision (audit_trail.action). */
export const RESOLVE_CHECK_AUDIT_ACTION = 'APPROVAL_RESOLVE_CHECK';

export const RESOLVE_CHECK_OUTCOMES = ['sudah_tercatat', 'belum_tercatat'] as const;
export type ResolveCheckOutcome = (typeof RESOLVE_CHECK_OUTCOMES)[number];

export const NEEDS_CHECK_MESSAGE = 'Eksekusi terputus tanpa jawaban pasti dan mungkin sudah tercatat. Pengajuan ditandai Perlu Cek: periksa datanya, lalu pilih "sudah tercatat" atau "belum tercatat".';

type StoredPayload = Partial<QueuedToolPayload> & Record<string, unknown>;

/** Tells the approvers and the requester that a request waits for a check. Never throws. */
async function notifyNeedsCheck(request: ApprovalRequest): Promise<void> {
  const payload = request.payload as StoredPayload | null;
  const what = payload?.confirm || payload?.tool || 'Permintaan AIRA';
  const link = approvalsLink(request.id);
  const metadata = { kind: 'approval', requestId: request.id, documentType: request.documentType };
  await notifyApprovers(request, {
    alone: true,
    title: 'Perlu Cek: Permintaan AIRA',
    message: `${what}: eksekusi terputus dan mungkin sudah tercatat. Periksa datanya lalu tandai sudah/belum tercatat.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
  });
  await notifyRequester(request, {
    decidersKnow: true,
    type: 'approval_pending',
    title: 'Permintaan AIRA perlu dicek',
    message: `${what}: eksekusi terputus sebelum ada jawaban pasti. Pemutus akan memeriksa apakah sudah tercatat.`,
    metadata,
  });
}

/** Executing -> NeedsCheck after an uncertain execution, keeping the error for the checker. */
export async function markNeedsCheck(request: ApprovalRequest, error: string): Promise<void> {
  const original = request.payload as StoredPayload | null;
  const payload = { ...(original ?? {}), lastError: error, lastErrorAt: new Date().toISOString() };
  const moved = await movingRequest(prisma, async (tx) => {
    const { count } = await tx.approvalRequest.updateMany({
      where: { id: request.id, status: AI_TOOL_EXECUTING },
      data: { status: AI_TOOL_NEEDS_CHECK, payload: payload as unknown as Prisma.InputJsonValue },
    });
    if (count > 0) await recordRequestEvent(tx, request.id, 'permintaan.perlu_cek');
    return count > 0;
  });
  if (!moved) return;
  logger.warn({ requestId: request.id, error }, 'MCP: eksekusi pengajuan AIRA tidak pasti; ditandai NeedsCheck');
  await notifyNeedsCheck(request);
}

/**
 * Boot: the server runs as one instance, so a request still Executing whose claim (payload
 * executingSince) is older than `before` was cut off by a restart while its call ran. Marks it
 * NeedsCheck. Rows from before executingSince existed count as old. `before` goes in as an ISO
 * string: a bare Date parameter is a timestamp without zone, read in the session's TimeZone.
 */
export async function sweepStaleExecuting(before: Date): Promise<number> {
  const moved = await movingRequest(prisma, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE approval_requests
         SET status = ${AI_TOOL_NEEDS_CHECK},
             payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object(
               'lastError', 'Server dimulai ulang saat eksekusi berjalan.',
               'lastErrorAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       WHERE status = ${AI_TOOL_EXECUTING}
         AND starts_with(document_type, ${AI_TOOL_DOC_PREFIX})
         AND (payload->>'executingSince' IS NULL OR (payload->>'executingSince')::timestamptz < ${before.toISOString()}::timestamptz)
      RETURNING id`;
    for (const { id } of rows) await recordRequestEvent(tx, id, 'permintaan.perlu_cek');
    return rows;
  });
  if (moved.length === 0) return 0;
  for (const row of await prisma.approvalRequest.findMany({ where: { id: { in: moved.map((r) => r.id) } } })) await notifyNeedsCheck(row);
  logger.warn({ count: moved.length }, 'MCP: pengajuan AIRA Executing dari proses sebelumnya ditandai NeedsCheck');
  return moved.length;
}

export interface ResolveCheckInput {
  requestId: string;
  outcome: ResolveCheckOutcome;
  actorUserId: string;
  note?: string;
}

export interface ResolveCheckResult {
  status: 'Approved' | 'Pending';
  /** Recorded, but as a request for approval of the document: that one is still to be decided. */
  forwardedTo?: string;
}

/**
 * A person's answer to NeedsCheck, with the same authority as a decision (assertCanDecide):
 * - sudah_tercatat: the call was recorded. Approved without running it again; a done claim of this
 *   approval's key gives the document id and number its answer carried, or the request for the
 *   document its route made instead (`forwardedTo`, kept in payload.result as after a normal run).
 * - belum_tercatat: it was not. Back to Pending so it can be approved again; a claim of this
 *   approval's key that a restart abandoned is deleted so the retry runs the handler. A claim that
 *   is done stays and the retry replays it (nothing posts twice). A request with a confirm_mode is
 *   refused then (AIRA_ALREADY_RECORDED): it may expire before the retry and be asked for again.
 * Neither is allowed while that claim is still inflight: the timed-out run may yet commit or fail.
 * null when there is no such AIRA request. Throws BusinessError: STALE_STATUS when it is not (or no
 * longer) NeedsCheck, AIRA_EXECUTION_IN_FLIGHT or AIRA_ALREADY_RECORDED (409), APPROVAL_* (403) from assertCanDecide.
 */
export async function resolveNeedsCheck(input: ResolveCheckInput): Promise<ResolveCheckResult | null> {
  const note = (input.note ?? '').trim();
  const request = await prisma.approvalRequest.findUnique({ where: { id: input.requestId } });
  if (!request || !isAiToolDocumentType(request.documentType)) return null;
  if (request.status !== AI_TOOL_NEEDS_CHECK) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS, 409);
  const { selfDecisionReason } = await assertCanDecide(prisma, request, input.actorUserId, { reason: note });

  const status = input.outcome === 'sudah_tercatat' ? 'Approved' : 'Pending';
  const stored = request.payload as StoredPayload | null;
  const { httpStatus, facts, forwardedTo, stillKnown } = await prisma.$transaction(async (tx) => {
    const run = await tx.idempotencyKey.findUnique({
      where: { userId_key: { userId: request.requestedBy, key: approvalIdempotencyKey(request.id) } },
      select: { status: true, responseStatus: true, responseBody: true },
    });
    if (run?.status === 'inflight') {
      throw new BusinessError('Eksekusi AIRA untuk pengajuan ini masih berjalan. Tunggu sampai selesai, lalu periksa lagi.', AIRA_EXECUTION_IN_FLIGHT, 409);
    }
    if (status === 'Pending' && request.confirmMode && run?.status === 'done') {
      throw new BusinessError('Permintaan ini ternyata sudah tercatat. Pilih "sudah tercatat".', AIRA_ALREADY_RECORDED, 409);
    }
    const answer = run?.status === 'done' ? { status: run.responseStatus ?? 200, body: run.responseBody } : { status: 200, body: null };
    const facts = postedFacts(stored?.tool ?? '', stored?.args ?? null, answer.status, answer.body);
    const passedOn = status === 'Approved' ? documentRequestOf(answer.body) : undefined;
    if (status === 'Approved') {
      const ref = pickRef(answer.body);
      const result = { status: answer.status, at: new Date().toISOString(), summary: null, facts, ...(passedOn ? { approvalId: passedOn } : {}) };
      await claimApprovalDecision(tx, request, {
        status: 'Approved', approvedBy: input.actorUserId, decidedAt: new Date(), ...(note ? { notes: note } : {}),
        ...(ref.id ? { documentId: ref.id } : {}),
        ...(ref.number ? { documentNumber: ref.number } : {}),
        // As approve.ts stores it: the daily summary reads the document and value here.
        ...(stored ? { payload: { ...stored, result } as unknown as Prisma.InputJsonValue } : {}),
      }, AI_TOOL_NEEDS_CHECK);
    } else {
      const payload = request.payload as StoredPayload | null;
      const moved = await tx.approvalRequest.updateMany({
        where: approvalSnapshotWhere(request, AI_TOOL_NEEDS_CHECK),
        data: { status: 'Pending', ...(payload?.expiresAt ? { payload: { ...payload, ...waitsAgain(payload) } as unknown as Prisma.InputJsonValue } : {}) },
      });
      if (moved.count !== 1) throw new BusinessError(APPROVAL_ALREADY_DECIDED, STALE_STATUS, 409);
      await tx.idempotencyKey.deleteMany({
        where: { userId: request.requestedBy, key: approvalIdempotencyKey(request.id), status: 'abandoned' },
      });
      await recordRequestEvent(tx, request.id, 'permintaan.gagal');
    }
    // The agent has not heard of this yet: recorded holds its next identical call once (mcp/callLog.ts), not recorded lets it go.
    if (request.confirmMode) {
      await tx.mcpCallLog.updateMany({
        where: { approvalId: request.id, decision: 'queued', actorUserId: request.requestedBy }, data: { error: status === 'Approved' ? CLOSED_AS_RECORDED : null },
      });
    }
    const audit = {
      outcome: input.outcome, status, note: note || null,
      documentType: request.documentType, tool: stored?.tool ?? null,
    };
    await tx.auditLog.create({
      data: { userId: input.actorUserId, action: RESOLVE_CHECK_AUDIT_ACTION, entityType: 'approvals', entityId: request.id, newValues: audit },
    });
    if (selfDecisionReason) {
      await tx.auditLog.create({
        data: {
          userId: input.actorUserId, action: SELF_DECISION_AUDIT_ACTION, entityType: 'approvals', entityId: request.id,
          newValues: { decision: 'resolve-check', status, reason: selfDecisionReason, documentType: request.documentType },
        },
      });
    }
    return { httpStatus: answer.status, facts, forwardedTo: passedOn, stillKnown: answer.body };
  });
  logger.info({ requestId: request.id, outcome: input.outcome, actorUserId: input.actorUserId }, 'MCP: Perlu Cek diputuskan');

  if (status === 'Approved') {
    await recordFacts({ approvalId: request.id, httpStatus }, facts);
    await handOnRequestFiles(request.id, stored, stillKnown);
    const what = stored?.confirm || stored?.tool || 'Permintaan';
    await notifyRequester(request, {
      type: 'approval_approved',
      title: 'Permintaan AIRA disetujui',
      message: forwardedTo
        ? `${what} sudah diteruskan ke persetujuan dokumen; belum tercatat sampai pengajuan dokumennya disetujui.`
        : `${what} dinyatakan sudah tercatat; tidak dijalankan ulang.`,
      metadata: { kind: 'approval', requestId: forwardedTo ?? request.id, documentType: request.documentType },
    });
  }
  return { status, ...(forwardedTo ? { forwardedTo } : {}) };
}
