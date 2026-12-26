// The Jalankan button on Telegram (plan step 13 PR-13.C2b): a request that waits for its requester's own
// press (mcp/ownConfirm.ts) is run from that person's private chat. The press goes through decideApproval
// like the one on the screen, so rights, expiry, claim and Perlu Cek are checked there.

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK } from '../mcp/constants';
import { readSameRequests, type SameRequest } from './approvalRequestList';
import { sameWords, wordsFor, type Words } from './notificationText';
import { answerCallbackQuery, editMessageText, escapeHtml, originWarningsOf, RUN_ANYWAY, runKeyboard, warningLines, type RunAction } from './telegramService';

function sameRequestWarning(same: SameRequest): string {
  if (same.status === 'Approved') return `Permintaan yang sama persis sudah dijalankan${same.documentNumber ? ` (${same.documentNumber})` : ''}. Jalankan yang ini hanya bila memang transaksi kedua.`;
  if (same.status === 'Pending') return 'Ada permintaan lain yang sama persis, yang juga menunggu Anda. Jalankan keduanya hanya bila memang ada dua transaksi.';
  return 'Permintaan yang sama persis belum pasti hasilnya dan mungkin sudah tercatat. Periksa datanya dulu.';
}

async function warningsBeforeRun(request: ApprovalRequest): Promise<string[]> {
  const [origin, sameOf] = await Promise.all([originWarningsOf(request), readSameRequests(prisma, [request])]);
  const { sameRequest } = sameOf(request.id);
  return sameRequest ? [...origin, sameRequestWarning(sameRequest)] : origin;
}

/** What to write under the message once the request is no longer waiting; null while it waits. A second press reads this too. */
function outcomeHtml(request: ApprovalRequest, say: Words): string | null {
  const result = (request.payload as { result?: { approvalId?: string } } | null)?.result;
  switch (request.status) {
    case 'Approved':
      return result?.approvalId
        ? say('✅ <b>Sudah dijalankan</b>, diteruskan ke persetujuan dokumen; belum tercatat sampai pengajuan dokumennya disetujui')
        : `${say('✅ <b>Sudah dijalankan</b>')}${request.documentNumber ? say(`, dokumen ${escapeHtml(request.documentNumber)}`) : ''}`;
    case AI_TOOL_EXECUTING:
      return say('⏳ Sedang dijalankan. Hasilnya bisa dilihat di menu Persetujuan.');
    case AI_TOOL_NEEDS_CHECK:
      return say('⚠️ <b>Perlu Cek</b>: hasilnya belum pasti dan mungkin sudah tercatat. Periksa datanya sebelum meminta AIRA mengajukannya lagi.');
    case 'Rejected':
      return say('❌ <b>Ditolak</b>, tidak dijalankan');
    case 'Withdrawn':
      return say('↩️ <b>Ditarik</b>, tidak dijalankan');
    default:
      return null;
  }
}

/** The part of a Telegram callback_query that is read here. */
interface Press {
  id: string;
  from?: { id: number };
  message?: { chat?: { id: number; type?: string }; message_id?: number; text?: string };
}

/** Handles apv:run and apv:run2. Only in the private chat of the account linked to the requester. The caller catches. */
export async function handleRunCallback(botToken: string, cb: Press, action: RunAction, requestId: string): Promise<void> {
  let say: Words = sameWords;
  const [fromId, chat, messageId] = [cb.from?.id, cb.message?.chat, cb.message?.message_id];
  const answer = (text: string) => answerCallbackQuery(botToken, cb.id, say(text));
  if (fromId == null || messageId == null || chat?.type !== 'private' || String(chat.id) !== String(fromId)) {
    return answer('Jalankan hanya bisa ditekan di chat pribadi Anda dengan bot ini.');
  }
  say = await wordsFor({ telegramChatId: String(fromId) });
  const baseText = cb.message?.text ?? '';
  const edit = (html: string, keyboard?: unknown) => editMessageText(botToken, chat.id, messageId, `${escapeHtml(baseText)}\n\n${html}`, keyboard);

  const request = await prisma.approvalRequest.findUnique({ where: { id: requestId }, include: { requester: { select: { telegramChatId: true } } } });
  if (!request?.confirmMode || request.requester.telegramChatId !== String(fromId)) {
    return answer('Hanya pengajunya yang bisa menjalankan permintaan ini.');
  }
  const settled = outcomeHtml(request, say);
  if (settled) {
    await answer('Sudah diproses.');
    return edit(settled);
  }
  if (request.amountState !== 'rupiah' && request.amountState !== 'tanpa_nilai') {
    return answer('Nilainya tidak diketahui. Baca isinya, lalu tekan Jalankan di menu Persetujuan.');
  }
  // RUN_ANYWAY answers the warnings this message shows, not one that came up after it.
  const warnings = (await warningsBeforeRun(request)).map(say);
  const unseen = action === RUN_ANYWAY ? warnings.filter((w) => !baseText.includes(w)) : warnings;
  if (unseen.length > 0) {
    await answer('Belum dijalankan. Baca peringatannya dulu.');
    return edit(`${say('Belum dijalankan.')}${warningLines(unseen)}`, runKeyboard(requestId, true, say));
  }

  const { decideApproval } = await import('./approvalDecision');
  const result = await decideApproval({ requestId, action: 'confirm', actorUserId: request.requestedBy });
  // What the request says now, not only this press: another one may have run it in the meantime.
  const after = await prisma.approvalRequest.findUnique({ where: { id: requestId } });
  const outcome = after && outcomeHtml(after, say);
  await answer(result.ok ? 'Sudah dijalankan.' : result.error || 'Gagal menjalankan.');
  const late = warningLines((result.originWarnings ?? []).map((o) => say(o.message)).filter((m) => !baseText.includes(m)));
  return edit(`${outcome ?? `⚠️ ${escapeHtml(say(result.error || 'Gagal menjalankan.'))}`}${late}`);
}
