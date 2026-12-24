// What the agent is told about a call that waited for its person's own press (mcp/ownConfirm.ts) when it
// sends the same idempotencyKey again. The stored first answer says "not run yet"; repeated after the
// press it would make the agent ask for the same transaction once more.

import { prisma } from '../lib/prisma';
import { otherRequiredRole } from '../services/approvalAuthority';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK } from './constants';
import { endOwnConfirm } from './ownConfirm';
import { pendingApproval, type QueuedToolPayload } from './queue';
import type { AgentResult } from './resultFormat';
import { needsCheckResult } from './retry';

/** Where the request stands at `now`; null when it is gone or is not one its requester runs. */
export async function ownPressAnswer(approvalId: string, readTool: string, now: Date = new Date()): Promise<AgentResult | null> {
  const request = await prisma.approvalRequest.findUnique({ where: { id: approvalId }, include: { requester: { select: { role: true } } } });
  if (!request?.confirmMode || !request.expiresAt) return null;
  const payload = (request.payload ?? {}) as unknown as Partial<QueuedToolPayload> & { lastErrorAt?: string };
  const about = { approvalId, confirm: payload.confirm, konfirmasi_sendiri: true, replayed: true };
  const done = (fields: Record<string, unknown>): AgentResult => {
    const structured = { ok: true, ...about, ...fields };
    return { isError: false, structured, text: JSON.stringify(structured) };
  };
  const ended = (status: string, error: string, fields: Record<string, unknown> = {}): AgentResult =>
    ({ isError: true, structured: { ok: false, status, error, ...about, ...fields }, text: error });

  switch (request.status) {
    case 'Approved': {
      const { result } = payload;
      const data = result?.summary ?? { id: request.documentId, number: request.documentNumber };
      if (result?.approvalId) {
        return done({
          status: 202, data, diteruskan_ke_persetujuan: true, approvalId: result.approvalId,
          message: 'Sudah dijalankan dan diteruskan ke persetujuan dokumen; belum tercatat sampai pengajuan dokumennya disetujui. Jangan mengajukannya lagi.',
        });
      }
      return done({ status: result?.status ?? 200, data, message: `Sudah dijalankan${request.documentNumber ? ` (${request.documentNumber})` : ''}. Jangan mengajukannya lagi.` });
    }
    case AI_TOOL_EXECUTING:
      return done({ status: 'running', message: 'Pengguna sudah menekan Jalankan; permintaan ini sedang dijalankan. Jangan mengajukannya lagi.' });
    case AI_TOOL_NEEDS_CHECK:
      return needsCheckResult({
        error: 'Permintaan ini sudah dijalankan, tetapi hasilnya belum pasti.', readTool, keyed: true, extra: about,
        advice: 'Jangan mengajukannya lagi. Data mungkin sudah tercatat; orang yang memutus persetujuan memeriksanya di Entaris (Persetujuan > Perlu Cek). Beri tahu pengguna.',
      });
    case 'Pending': {
      const waits = request.expiresAt > now;
      const role = await otherRequiredRole(prisma, request, request.requester.role);
      if (role) {
        // Pressed or decided meanwhile: the answer is what became of it.
        if (waits && !(await endOwnConfirm(approvalId, now))) return ownPressAnswer(approvalId, readTool, now);
        const checkFirst = payload.lastErrorAt ? `Percobaan menjalankannya gagal atau terputus: periksa dulu dengan ${readTool} apakah datanya sudah tercatat. Bila belum dan` : 'Bila';
        return ended('other_role', `Belum dijalankan, dan pengguna tidak bisa lagi menjalankannya sendiri: aturan persetujuan sekarang meminta peran ${role}. ${checkFirst} pengguna masih menginginkannya, kirim lagi dengan idempotencyKey baru; peran itu yang memutus.`);
      }
      if (waits) return done(pendingApproval({ approvalId, confirm: payload.confirm ?? '', expiresAt: request.expiresAt }).structured);
      if (!payload.lastErrorAt) return ended('expired', 'Permintaan ini kedaluwarsa dan tidak dijalankan. Bila pengguna masih menginginkannya, kirim lagi dengan idempotencyKey baru.');
      return ended('expired', `Permintaan ini kedaluwarsa, dan percobaan menjalankannya gagal atau terputus. Periksa dulu dengan ${readTool} apakah datanya sudah tercatat. Bila belum dan pengguna masih menginginkannya, kirim lagi dengan idempotencyKey baru.`);
    }
    case 'Withdrawn':
      return ended('withdrawn', 'Permintaan ini sudah ditarik dan tidak dijalankan. Bila pengguna memintanya lagi, kirim dengan idempotencyKey baru.');
    default:
      return ended('rejected', 'Permintaan ini ditolak dan tidak dijalankan. Bila pengguna memintanya lagi, kirim dengan idempotencyKey baru.', { alasan: request.notes === payload.confirm ? null : request.notes });
  }
}
