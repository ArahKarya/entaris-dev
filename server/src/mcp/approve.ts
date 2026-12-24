// Persetujuan pengajuan `ai_tool:*`: klaim atomik → jalankan sebagai aktor asli → tandai Approved.
// Dipanggil dari services/approvalDecision.ts (web /approvals dan tombol Telegram memakai jalur sama).

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { notifyApprovalFailed } from '../services/approvalFailureNotice';
import { notifyUsers } from '../services/notificationService';
import { executeApprovedToolCall, type QueuedToolPayload } from './queue';
import { documentNumberOf } from './docLabels';
import { explainExecutionError } from './idShape';
import { approvalSnapshotWhere } from '../services/approvalClaim';
import { AI_TOOL_EXECUTING } from './constants';
import { AIRA_NEEDS_CHECK, NEEDS_CHECK_MESSAGE, markNeedsCheck } from './needsCheck';
import { recordFacts } from './callLog';
import { postedFacts } from './postedFacts';

export interface AiToolApprovalOutcome {
  ok: boolean;
  status?: 'Approved';
  docNumber?: string;
  documentType?: string;
  /** The request for the document that the route made: nothing is recorded until it is approved. */
  forwardedTo?: string;
  error?: string;
  /** Error code from the handler (e.g. PERIOD_CLOSED); POST /approvals/requests/:id/approve returns it. */
  code?: string;
  /** ApprovedExecution.notice */
  message?: string;
}

/** The request in the server's own words: `confirm` also holds what the agent wrote in the arguments. */
async function requestSubject(payload: QueuedToolPayload | null): Promise<string> {
  if (!payload?.tool) return 'Permintaan AIRA';
  const number = await documentNumberOf(payload.handler, payload.args ?? {});
  return `Permintaan AIRA (${payload.tool}${number ? ` ${number}` : ''})`;
}

export async function approveQueuedToolCall(
  request: ApprovalRequest,
  deciderUserId: string,
  note: string,
): Promise<AiToolApprovalOutcome> {
  // Klaim: Pending → Executing (tak bisa dobel-eksekusi walau dua approver menekan bersamaan), hanya
  // selama nominal, peran dan payload masih yang diperiksa assertCanDecide. executingSince lets the
  // boot sweep (sweepStaleExecuting) tell a claim of an earlier process from one of this process.
  const claimed = await prisma.approvalRequest.updateMany({
    where: approvalSnapshotWhere(request, 'Pending'),
    data: {
      status: AI_TOOL_EXECUTING,
      payload: { ...((request.payload as Record<string, unknown> | null) ?? {}), executingSince: new Date().toISOString() } as Prisma.InputJsonValue,
    },
  });
  if (claimed.count === 0) return { ok: false, error: 'Pengajuan sudah diproses.' };

  const exec = await executeApprovedToolCall(request);
  const original = request.payload as unknown as QueuedToolPayload | null;

  if (!exec.ok && exec.uncertain) {
    // Timeout, network, 5xx or an abandoned claim: the call may have been recorded. NeedsCheck, never
    // back to Pending, so nobody approves it blindly again (E7-R4).
    await markNeedsCheck(request, explainExecutionError(exec.error ?? 'Eksekusi terputus.'));
    return { ok: false, error: NEEDS_CHECK_MESSAGE, code: AIRA_NEEDS_CHECK };
  }

  if (!exec.ok) {
    // Tak ada efek (handler menolak / aktor tak valid) → kembali Pending; approver boleh menolak.
    const reason = explainExecutionError(exec.error ?? 'Eksekusi gagal.');
    const failed = { ...(original ?? {}), lastError: reason, lastErrorAt: new Date().toISOString() };
    await prisma.approvalRequest.update({
      where: { id: request.id },
      data: { status: 'Pending', payload: failed as unknown as Prisma.InputJsonValue },
    });
    logger.warn({ requestId: request.id, error: exec.error }, 'MCP: eksekusi pengajuan AIRA gagal; dikembalikan ke Pending');
    // Whoever pressed Jalankan on their own request reads the reason there.
    if (!request.confirmMode) await notifyApprovalFailed(request, await requestSubject(original), reason);
    return { ok: false, error: `Eksekusi gagal: ${exec.error ?? 'tidak diketahui'}`, ...(exec.code ? { code: exec.code } : {}) };
  }

  // Read by the daily summary (the request) and the call history (the call that queued it).
  const facts = postedFacts(original?.tool ?? '', original?.args ?? {}, exec.status ?? 200, exec.answer);
  const executed = exec.payload?.result ? { ...exec.payload, result: { ...exec.payload.result, facts } } : exec.payload;
  await prisma.approvalRequest.update({
    where: { id: request.id },
    data: {
      status: 'Approved',
      approvedBy: deciderUserId,
      decidedAt: new Date(),
      ...(note ? { notes: note } : {}),
      ...(exec.documentId ? { documentId: exec.documentId } : {}),
      ...(exec.docNumber ? { documentNumber: exec.docNumber } : {}),
      payload: executed as unknown as Prisma.InputJsonValue,
    },
  });
  await recordFacts({ approvalId: request.id, httpStatus: exec.status }, facts);
  const what = original?.confirm || original?.tool || 'Permintaan';
  const done = `${what} telah disetujui dan dijalankan${exec.docNumber ? ` (${exec.docNumber})` : ''}.`;
  // Whoever pressed Jalankan on their own request reads the outcome there.
  if (!request.confirmMode) await notifyUsers(prisma, {
    userIds: [request.requestedBy],
    type: 'approval_approved',
    title: 'Permintaan AIRA disetujui',
    message: exec.forwardedTo
      ? `${what} telah disetujui dan diteruskan ke persetujuan dokumen; belum tercatat sampai pengajuan dokumennya disetujui.`
      : exec.notice ? `${done} ${exec.notice}` : done,
    metadata: { kind: 'approval', requestId: exec.forwardedTo ?? request.id, documentType: request.documentType },
  });
  logger.info({ requestId: request.id, tool: original?.tool, approvedBy: deciderUserId, status: exec.status }, 'MCP: pengajuan AIRA disetujui + dieksekusi sebagai aktor asli');
  return {
    ok: true, status: 'Approved', docNumber: exec.docNumber, documentType: request.documentType,
    ...(exec.forwardedTo ? { forwardedTo: exec.forwardedTo } : {}), ...(exec.notice ? { message: exec.notice } : {}),
  };
}
