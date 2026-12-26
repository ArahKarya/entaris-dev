// What became of a request an agent queued (PR-13.A2): whether a request already ran, so nobody is told
// to make it once more and nothing takes its place (every way out of Pending asks earlierRunOf), and what a repeated key hears about a request decided since.

import type { ApprovalRequest, IdempotencyKey, Prisma } from '@prisma/client';
import { getTool } from '../ai/registry';
import { prisma } from '../lib/prisma';
import { apiPath } from '../middleware/idempotency';
import { comesBackAfterRevision } from '../services/approvalResubmit';
import { wasReplaced } from '../services/approvalWithdraw';
import { AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, approvalIdempotencyKey, isAiToolDocumentType } from './constants';
import { ArgsError, buildRequest } from './execute';
import { findAuditedAnswer, pickRef, type QueuedToolPayload } from './queue';
import { documentRequestOf } from './resultFormat';

/** A person asked for a revision of an AIRA request that already ran: a new request would post it twice. */
export const AIRA_REQUEST_ALREADY_RAN = 'AIRA_REQUEST_ALREADY_RAN';

type Told = { message: string };
export interface EarlierRun {
  /** Instead of asking for a revision: Setuju answers from that run and posts nothing. */
  refusal: Told;
  /** Once the request is closed anyway. */
  closed: Told;
}

const recorded = (number?: string): EarlierRun => (number
  ? {
    refusal: { message: `Permintaan ini sudah dijalankan dan tercatat (${number}). Tekan Setuju untuk menutupnya tanpa menjalankannya lagi, atau Tolak.` },
    closed: { message: `Permintaan ini sudah dijalankan dan tercatat (${number}). Jangan mengajukannya lagi.` },
  }
  : {
    refusal: { message: 'Permintaan ini sudah dijalankan dan tercatat. Tekan Setuju untuk menutupnya tanpa menjalankannya lagi, atau Tolak.' },
    closed: { message: 'Permintaan ini sudah dijalankan dan tercatat. Jangan mengajukannya lagi.' },
  });
const PASSED_ON: EarlierRun = {
  refusal: { message: 'Permintaan ini sudah dijalankan dan diteruskan ke persetujuan dokumen. Tekan Setuju untuk menutupnya tanpa menjalankannya lagi, atau Tolak.' },
  closed: { message: 'Permintaan ini sudah dijalankan dan diteruskan ke persetujuan dokumen. Jangan mengajukannya lagi.' },
};
const UNKNOWN: EarlierRun = {
  refusal: { message: 'Permintaan ini pernah dijalankan dan mungkin sudah tercatat. Tekan Setuju untuk menandainya Perlu Cek tanpa menjalankannya lagi, atau Tolak.' },
  closed: { message: 'Permintaan ini pernah dijalankan dan mungkin sudah tercatat. Periksa datanya sebelum mengajukan lagi.' },
};

type StoredCall = Partial<QueuedToolPayload> | null;

/**
 * Whether a claim under the key of a request is the call of that request. Until the middleware kept these
 * keys to Entaris, the requester could send any other call under it. The route is the one stored with the
 * request or the one of the tool today: an update may have come between the two.
 */
function isOwnCall(claim: Pick<IdempotencyKey, 'method' | 'path'>, call: StoredCall): boolean {
  if (!call?.tool) return false;
  return [call.handler, getTool(call.tool)?.handler].some((handler) => {
    if (!handler) return false;
    try {
      const { method, path } = buildRequest({ handler, params: [] }, call.args ?? {});
      return method === claim.method && apiPath(path) === claim.path;
    } catch (err) {
      if (err instanceof ArgsError) return false; // such a call is never sent
      throw err;
    }
  });
}

/** Shape of the numbers Entaris gives. No space or dot, so neither a sentence nor a link fits. */
const DOCUMENT_NUMBER_RE = /^(?=.*\d)[A-Za-z0-9/-]{1,40}$/;

/** The document number for a sentence of Entaris itself: never a free text field, nor what the agent wrote in its call. */
function statedNumber(answer: unknown, call: StoredCall): string | undefined {
  const { number } = pickRef(answer);
  if (!number || !DOCUMENT_NUMBER_RE.test(number)) return undefined;
  return JSON.stringify(call?.args ?? {}).includes(number) ? undefined : number;
}

/**
 * The run of an AIRA request that was put back to Pending without its answer: its claim is still there
 * (needsCheck.resolveNeedsCheck keeps a done one), or a version 4.2.x audited it. null = it never ran,
 * or was refused, which releases the claim. The claim outlives its request (middleware/idempotency.ts).
 */
export async function earlierRunOf(
  request: Pick<ApprovalRequest, 'id' | 'documentType' | 'requestedBy' | 'payload'>,
  db: Pick<Prisma.TransactionClient, 'idempotencyKey' | 'auditLog'> = prisma,
): Promise<EarlierRun | null> {
  if (!isAiToolDocumentType(request.documentType)) return null;
  const call = request.payload as StoredCall;
  const claim = await db.idempotencyKey.findUnique({
    where: { userId_key: { userId: request.requestedBy, key: approvalIdempotencyKey(request.id) } },
    select: { method: true, path: true, status: true, responseBody: true },
  });
  const run = claim && isOwnCall(claim, call) ? claim : null;
  if (run && run.status !== 'done') return UNKNOWN;
  const answer = run ? run.responseBody : (await findAuditedAnswer(request.requestedBy, 'approvalId', request.id, db))?.newValues;
  if (answer === undefined) return null;
  return documentRequestOf(answer) ? PASSED_ON : recorded(statedNumber(answer, call));
}

const CLOSED: Told = { message: 'Pengajuan ini sudah ditutup dan tidak ada yang dijalankan. Baca alasannya. Bila pengguna masih menginginkannya, perbaiki lalu panggil lagi dengan idempotencyKey baru; dengan kunci yang sama tidak ada yang diajukan.' };
/** Not CLOSED: the old call under a new key would wait next to its replacement, or repeat what that one recorded. */
const REPLACED: Told = { message: 'Pengajuan ini sudah digantikan pengajuan atau panggilan lain dari Anda, yang mungkin masih menunggu atau sudah tercatat. Cek penggantinya dengan appr_requests_list (mine: true); bila tidak ada di sana, cek datanya. Jangan mengirim panggilan ini lagi, juga dengan kunci lain.' };

/**
 * What the agent hears about its request besides the answer stored when it was queued, which says for
 * ever that it waits. Fields are only added; `message` changes once the request no longer waits.
 */
export async function requestNow(approvalId: string, actorUserId: string): Promise<Record<string, unknown>> {
  const request = await prisma.approvalRequest.findFirst({ where: { id: approvalId, requestedBy: actorUserId } });
  if (!request) return {};
  const { status, documentType, documentNumber, notes } = request;
  const payload = request.payload as Partial<QueuedToolPayload> | null;
  // A rejection without a reason leaves the title the request was queued with.
  const alasan = notes && notes !== payload?.confirm ? { alasan: notes } : {};
  const now = { status_pengajuan: status };

  if (status === 'Rejected' || status === 'Withdrawn' || status === 'Expired' || (status === 'NeedsRevision' && !comesBackAfterRevision(documentType))) {
    const ran = await earlierRunOf(request);
    return { ...now, ...alasan, ...(ran?.closed ?? (wasReplaced(request) ? REPLACED : CLOSED)) };
  }
  if (status === 'NeedsRevision') return { ...now, ...alasan, message: 'Penyetuju meminta pengajuan ini diperbaiki. Baca alasannya, lalu ajukan ulang dengan appr_resubmit; Purchase Order diperbaiki sebagai draft lalu diajukan lagi.' };
  if (status === 'Approved') {
    const next = payload?.result?.approvalId;
    return next
      ? { ...now, message: `Pengajuan ini sudah disetujui dan diteruskan ke persetujuan dokumen (${next}); dokumennya belum tercatat sampai itu disetujui. Lihat dengan appr_request_get.` }
      : { ...now, message: `Pengajuan ini sudah disetujui dan dijalankan${documentNumber ? ` (${documentNumber})` : ''}. Jangan mengajukannya lagi.` };
  }
  if (status === AI_TOOL_EXECUTING || status === AI_TOOL_NEEDS_CHECK) return { ...now, message: 'Pengajuan ini sudah disetujui, tetapi hasilnya belum pasti. Tunggu sampai orang memeriksanya; jangan mengajukannya lagi.' };
  return now;
}
