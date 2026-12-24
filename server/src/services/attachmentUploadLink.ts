// Upload links (tool att_upload_link): an agent cannot carry a photo in a JSON-RPC body of 256 KB, so it
// asks for a signed link to one document and sends the file there. The ticket proves who asked and for
// what; whether that is still allowed is judged again when the file arrives, before and after its bytes.

import express, { type Request, type Response } from 'express';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import { buildAuditData } from '../middleware/auditTrail';
import { checkUploader, UPLOAD_LINK_TOOL } from '../mcp/uploadGate';
import { detectMimeFromMagicBytes, UndecodableImageError } from '../utils/fileStorage';
import { ATTACHMENT_REF_TYPES, checkAttachmentAccess, isAttachmentRefType } from './attachmentAccess';
import { buildUploadUrl, consumeJti, FILE_TICKET_TTL_SEC, fileTicketSecret, releaseJti, signUploadTicket, verifyUploadTicket, type UploadTicketPayload } from './fileTicket';
import { addPaymentRequestAttachments, StoreOutcomeUnknownError, type AttachmentAudit, type AttachmentScope, type IncomingPrFile } from './paymentRequestAttachments';
import { checkEditable } from './paymentRequestRules';
import { checkSettlementEditable } from './paymentRequestSettlementRules';
import { addTransactionAttachments, checkReference, TX_MAX_FILE_SIZE } from './transactionAttachments';

/** A link asked for from the screen (403). */
export const UPLOAD_LINK_AGENT_ONLY = 'UPLOAD_LINK_AGENT_ONLY';
/** Not an upload link, or older than five minutes (401). */
export const UPLOAD_LINK_INVALID = 'UPLOAD_LINK_INVALID';
/** The link took its file, or is receiving one now (410): the file may well be attached. */
export const UPLOAD_LINK_USED = 'UPLOAD_LINK_USED';
/** AIRA, the token or the person may not upload any more (403, or 503 while AIRA is off). */
export const UPLOAD_NOT_ALLOWED = 'UPLOAD_NOT_ALLOWED';
/** Sent as a form or JSON (415). */
export const UPLOAD_NOT_RAW = 'UPLOAD_NOT_RAW';
export const UPLOAD_TOO_LARGE = 'UPLOAD_TOO_LARGE';
/** The database stopped answering while the file was recorded (503): it may or may not be attached. */
export const UPLOAD_UNCERTAIN = 'UPLOAD_UNCERTAIN';
/** The contents are not of the type the link was made for (400). */
export const UPLOAD_TYPE_MISMATCH = 'UPLOAD_TYPE_MISMATCH';

/** A refusal of the upload route; nothing was stored, unless the code is UPLOAD_LINK_USED or UPLOAD_UNCERTAIN. */
export class UploadRefusedError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'UploadRefusedError';
  }
}

/** Documents with their own attachment table; every other type is an ATTACHMENT_REF_TYPES. */
const REQUEST_SCOPES: ReadonlyMap<string, AttachmentScope> = new Map([['payment_request', 'REQUEST'], ['payment_request_settlement', 'SETTLEMENT']]);
export const UPLOAD_REF_TYPES: readonly string[] = [...ATTACHMENT_REF_TYPES, ...REQUEST_SCOPES.keys()];

interface UploadTarget { refType: string; ref: string }

const standInFor = (refType: string) => (REQUEST_SCOPES.has(refType) ? 'payreq_attachment_add' : 'att_upload');
/** The tool that shows whether a file is attached. */
const listToolOf = (refType: string) => (REQUEST_SCOPES.has(refType) ? 'payreq_get' : 'att_list');

/** The rules of POST /attachments/json and /payment-requests/:id/attachments/json, for this person now. */
async function assertMayAttach({ refType, ref }: UploadTarget, actor: { userId: string; role: string }): Promise<void> {
  const scope = REQUEST_SCOPES.get(refType);
  if (scope) {
    const pr = await prisma.paymentRequest.findUnique({ where: { id: ref }, select: { status: true, requesterId: true, settlementStatus: true, settlementSupervisorId: true } });
    // Only the requester attaches; anyone else does not learn that the request exists.
    if (!pr || pr.requesterId !== actor.userId) throw new UploadRefusedError('Pengajuan tidak ditemukan.', 404);
    const editable = scope === 'SETTLEMENT' ? checkSettlementEditable(pr, actor.userId) : checkEditable(pr, actor.userId);
    if (!editable.ok) throw new UploadRefusedError(editable.error, 400);
    return;
  }
  if (!isAttachmentRefType(refType)) throw new UploadRefusedError(`referenceType harus salah satu dari: ${UPLOAD_REF_TYPES.join(', ')}.`, 400);
  const access = await checkAttachmentAccess(actor, refType, ref, 'edit');
  if (!access.ok) throw new UploadRefusedError(access.error, access.status);
  const found = await checkReference(refType, ref);
  if (!found.ok) throw new UploadRefusedError(found.error, found.status);
}

interface StoredRow { id: string; fileName: string; mimeType: string; fileSize: number; createdAt: Date }

async function attach({ refType, ref }: UploadTarget, uploadedBy: string, file: IncomingPrFile, audit: AttachmentAudit<StoredRow>): Promise<StoredRow> {
  const scope = REQUEST_SCOPES.get(refType);
  if (scope) return (await addPaymentRequestAttachments(ref, scope, uploadedBy, [file], audit))[0];
  if (!isAttachmentRefType(refType)) throw new UploadRefusedError('referenceType tidak dikenal.', 400);
  return (await addTransactionAttachments(refType, ref, uploadedBy, [file], audit))[0];
}

export interface UploadLinkInput { referenceType: string; referenceId: string; fileName: string; mimeType: string; fileSize?: number }

/** A link for one file, for the agent call behind `user`. */
export async function createUploadLink(user: NonNullable<AuthRequest['user']>, input: UploadLinkInput) {
  // The ticket is tied to the token of the call, so that revoking the token ends it.
  if (user.via !== 'mcp' || !user.mcpTokenId) {
    throw new UploadRefusedError('Tautan unggah hanya untuk agen AIRA. Di layar Entaris, unggah berkasnya langsung di dokumennya.', 403, UPLOAD_LINK_AGENT_ONLY);
  }
  const target = { refType: input.referenceType, ref: input.referenceId };
  const approvalId = user.mcpApprovalId ?? null;
  await authorize({ ...target, uid: user.userId, tokenId: user.mcpTokenId, approvalId });
  const maxBytes = input.fileSize ?? TX_MAX_FILE_SIZE;
  const ticket = signUploadTicket(fileTicketSecret(), {
    ...target, uid: user.userId, tokenId: user.mcpTokenId, channel: user.mcpChannel ?? null, approvalId, fn: input.fileName, mime: input.mimeType, max: maxBytes,
  });
  const { url, absolute } = buildUploadUrl(ticket);
  return {
    url,
    method: 'PUT',
    fileName: input.fileName,
    mimeType: input.mimeType,
    maxBytes,
    expiresInSeconds: FILE_TICKET_TTL_SEC,
    oneTimeUse: true,
    ...(absolute ? {} : { warning: 'PUBLIC_BASE_URL belum diatur: url relatif, tambahkan alamat publik aplikasi di depannya.' }),
  };
}

const tooLarge = (max: number) => new UploadRefusedError(`Berkas lebih besar dari batas tautan ini (${max} byte). Kecilkan berkasnya, atau minta tautan baru dengan ukuran yang benar (maksimal 5 MB).`, 413, UPLOAD_TOO_LARGE);

/** The raw body, in memory and never more than `max` bytes of it. */
async function readFile(req: Request, res: Response, max: number): Promise<Buffer> {
  if (!req.is('multipart/form-data')) {
    await new Promise<void>((resolve, reject) => {
      express.raw({ type: () => true, limit: max })(req, res, (err?: unknown) => {
        if (!err) return resolve();
        const { type } = err as { type?: string };
        return reject(type === 'entity.too.large' ? tooLarge(max) : new UploadRefusedError('Berkas tidak terkirim utuh. Kirim ulang ke tautan yang sama.', 400));
      });
    });
    const body: unknown = req.body;
    if (Buffer.isBuffer(body) && body.length > 0) return body;
    if (body === undefined || Buffer.isBuffer(body)) throw new UploadRefusedError('Berkas kosong. Kirim isi berkasnya sebagai body permintaan.', 400);
  }
  // A form, or JSON that index.ts has parsed already.
  throw new UploadRefusedError('Kirim isi berkas mentah sebagai body permintaan (PUT), bukan formulir atau JSON.', 415, UPLOAD_NOT_RAW);
}

/** Judges the ticket holder and the document as they are now. */
async function authorize(p: UploadTarget & Pick<UploadTicketPayload, 'uid' | 'tokenId' | 'approvalId'>): Promise<{ role: string; tokenName: string }> {
  const uploader = await checkUploader({ userId: p.uid, tokenId: p.tokenId, standsFor: standInFor(p.refType), approvalId: p.approvalId });
  if (!uploader.ok) throw new UploadRefusedError(uploader.error, uploader.status, UPLOAD_NOT_ALLOWED);
  await assertMayAttach(p, { userId: p.uid, role: uploader.role });
  return uploader;
}

export interface UploadedFile { id: string; referenceType: string; referenceId: string; fileName: string; mimeType: string; fileSize: number; createdAt: Date }

/** Stores the file sent to an upload link and its audit row, or throws an UploadRefusedError. */
export async function receiveUpload(p: UploadTicketPayload, req: Request, res: Response): Promise<UploadedFile> {
  await authorize(p);
  // Claimed before the body is read, so one link never holds more than one file in memory.
  if (!consumeJti(p.jti, p.exp)) {
    throw new UploadRefusedError(`Tautan unggah ini sudah dipakai, jadi berkasnya mungkin sudah terlampir. Periksa dengan ${listToolOf(p.refType)} sebelum meminta tautan baru.`, 410, UPLOAD_LINK_USED);
  }
  try {
    const buffer = await readFile(req, res, p.max);
    const detected = detectMimeFromMagicBytes(buffer);
    if (detected !== p.mime) {
      throw new UploadRefusedError(`Isi berkas (${detected ?? 'tidak dikenal'}) bukan ${p.mime} seperti yang diminta untuk tautan ini. Minta tautan baru dengan mimeType yang benar.`, 400, UPLOAD_TYPE_MISMATCH);
    }
    const { role, tokenName } = await authorize(p); // sending the file may have taken minutes
    const describe = ({ id, fileName, mimeType, fileSize, createdAt }: StoredRow): UploadedFile => ({ id, referenceType: p.refType, referenceId: p.ref, fileName, mimeType, fileSize, createdAt });
    const row = await attach(p, p.uid, { buffer, originalname: p.fn, mimetype: p.mime, mustDecode: true }, (tx, stored) => tx.auditLog.create({
      data: buildAuditData({
        user: { userId: p.uid, role, via: 'mcp', mcpToken: tokenName, mcpTokenId: p.tokenId, mcpChannel: p.channel ?? undefined, mcpTool: UPLOAD_LINK_TOOL, mcpApprovalId: p.approvalId ?? undefined },
        method: 'POST', originalUrl: '/api/attachments', body: describe(stored), before: null, ip: req.ip, userAgent: req.get('user-agent'),
      }),
    }));
    return describe(row);
  } catch (err) {
    // The link stays used: a second try could attach the file twice.
    if (err instanceof StoreOutcomeUnknownError) {
      throw new UploadRefusedError(`Belum pasti apakah berkasnya terlampir. Periksa dengan ${listToolOf(p.refType)} sebelum meminta tautan baru.`, 503, UPLOAD_UNCERTAIN);
    }
    releaseJti(p.jti);
    if (err instanceof UndecodableImageError) throw new UploadRefusedError('Gambar ini tidak bisa dibaca: berkasnya rusak, terpotong, atau bukan gambar. Tidak ada yang disimpan.', 400, UPLOAD_TYPE_MISMATCH);
    throw err;
  }
}

/** The ticket of an upload link; throws when it is none, or no longer valid. */
export function openUploadTicket(ticket: string): UploadTicketPayload {
  const p = verifyUploadTicket(fileTicketSecret(), ticket);
  if (!p) throw new UploadRefusedError('Tautan unggah tidak valid atau sudah kedaluwarsa. Minta tautan baru.', 401, UPLOAD_LINK_INVALID);
  return p;
}
