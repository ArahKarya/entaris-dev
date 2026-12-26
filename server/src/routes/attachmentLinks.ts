import { Router, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { assertAttachmentInToolsets, assertPdfInToolsets } from '../mcp/toolsetScope';
import type { AuthRequest } from '../middleware/auth';
import { handleRouteError } from '../utils/errors';
import { checkAttachmentAccess, isAttachmentRefType } from '../services/attachmentAccess';
import { canViewRequest, PR_MODULE } from '../services/paymentRequestRules';
import { paymentRequestViewer } from '../services/paymentRequestViewer';
import { can } from '../services/permissionService';
import { isPdfKind, PDF_DOCS, type PdfKind } from '../services/documentPdf';
import { createUploadLink, UploadRefusedError } from '../services/attachmentUploadLink';
import { AttachmentUploadLinkSchema } from '../utils/schemas';
import { validateBody } from '../utils/validate';
import { buildDownloadUrl, FILE_TICKET_TTL_SEC, fileTicketSecret, signFileTicket } from '../services/fileTicket';

const router = Router();
const actorOf = (req: AuthRequest) => (req.user ? { userId: req.user.userId, role: req.user.role } : undefined);

const attachmentLinkSchema = z.object({ attachmentId: z.string().uuid('attachmentId harus UUID.') });

// POST /api/attachments/download-link — tiket unduh isi lampiran (ACL `view` dokumen induk).
router.post('/download-link', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = attachmentLinkSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Input tidak valid.' });
    const att = await prisma.transactionAttachment.findUnique({ where: { id: parsed.data.attachmentId } });
    if (!att) return res.status(404).json({ error: 'Lampiran tidak ditemukan.' });
    if (!isAttachmentRefType(att.referenceType)) return res.status(400).json({ error: 'Jenis dokumen lampiran tidak dikenal.' });
    const access = await checkAttachmentAccess(actorOf(req), att.referenceType, att.referenceId, 'view');
    if (!access.ok) return res.status(access.status).json({ error: access.error });
    await assertAttachmentInToolsets(req.user!, att.referenceType, att.referenceId);

    const ticket = signFileTicket(fileTicketSecret(), { uid: req.user!.userId, kind: 'attachment', ref: att.id, fn: att.fileName });
    const { url, absolute } = buildDownloadUrl(ticket);
    return res.json({
      url,
      fileName: att.fileName,
      mimeType: att.mimeType,
      size: att.fileSize,
      expiresInSeconds: FILE_TICKET_TTL_SEC,
      oneTimeUse: true,
      ...(absolute ? {} : { warning: 'PUBLIC_BASE_URL belum diatur: url relatif, tambahkan alamat publik aplikasi di depannya.' }),
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /attachments/download-link', 'Gagal membuat tautan unduh.');
  }
});

// POST /api/attachments/upload-link — tautan bertanda tangan untuk mengirim satu lampiran (izin edit dokumen induk).
router.post('/upload-link', async (req: AuthRequest, res: Response) => {
  try {
    const body = validateBody(AttachmentUploadLinkSchema, req.body, res);
    if (!body) return;
    return res.json(await createUploadLink(req.user!, body));
  } catch (error) {
    if (error instanceof UploadRefusedError) return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    return handleRouteError(res, error, 'POST /attachments/upload-link', 'Gagal membuat tautan unggah.');
  }
});

const pdfLinkSchema = z.object({
  docType: z.string().min(1).max(40),
  docId: z.string().min(1).max(100),
});

// Modul RBAC per jenis PDF (view), lihat mayLinkPdf. Pemeriksaan penuh tetap terjadi lagi saat unduh (GET detail atas nama pengguna).
const PDF_MODULE: Record<PdfKind, string> = {
  quotation: 'quotation',
  proforma_invoice: 'proforma_invoice',
  sales_order: 'sales_order',
  sales_return: 'sales_return',
  purchase_order: 'purchase_order',
  delivery_order: 'delivery_order',
  goods_receipt: 'goods_receipt',
  stock_transfer: 'stock_transfer',
  stock_opname: 'stock_opname',
  production_run: 'production',
  sales_invoice: 'sales_invoice',
  purchase_invoice: 'purchase_invoice',
  payment_request: 'payment_request',
  payment_request_settlement: 'payment_request',
  report_profit_loss: 'reports',
  report_balance_sheet: 'reports',
  report_trial_balance: 'reports',
  report_cash_flow: 'reports',
  report_aging: 'reports',
  report_daily: 'reports',
};

/** Hak atas dokumennya: izin lihat modulnya, atau untuk pengajuan pembayaran siapa pun yang boleh membuka pengajuan itu. */
async function mayLinkPdf(user: NonNullable<AuthRequest['user']>, docType: PdfKind, docId: string): Promise<boolean> {
  if (await can(user.role, PDF_MODULE[docType], 'view')) return true;
  if (PDF_MODULE[docType] !== PR_MODULE) return false;
  const pr = await prisma.paymentRequest.findUnique({
    where: { id: docId },
    select: { status: true, requesterId: true, supervisorId: true, directorRole: true, settlementSupervisorId: true },
  });
  return !!pr && canViewRequest(pr, await paymentRequestViewer(user));
}

// POST /api/attachments/pdf-link — tiket unduh PDF dokumen (dirender server dengan templat yang sama dengan UI).
router.post('/pdf-link', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = pdfLinkSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Input tidak valid.' });
    const { docType, docId } = parsed.data;
    if (!isPdfKind(docType)) {
      return res.status(400).json({ error: `docType harus salah satu dari: ${Object.keys(PDF_DOCS).join(', ')}.` });
    }
    if (!req.user || !(await mayLinkPdf(req.user, docType, docId))) {
      return res.status(403).json({ error: 'Akses ditolak: Tidak memiliki izin.' });
    }
    await assertPdfInToolsets(req.user, docType);
    if (!PDF_DOCS[docType].path(encodeURIComponent(docId))) {
      return res.status(400).json({ error: `docId tidak valid untuk ${docType}. ${PDF_DOCS[docType].hint ?? ''}`.trim() });
    }
    const label = PDF_DOCS[docType].label.replace(/\s+/g, '-');
    const suffix = docType.startsWith('report_') ? docId.replace(/\.\./g, '-sd-').replace('@', '-') : docId.slice(0, 8);
    const fn = `${label}-${suffix}.pdf`;
    const ticket = signFileTicket(fileTicketSecret(), { uid: req.user.userId, kind: 'document-pdf', ref: `${docType}:${docId}`, fn });
    const { url, absolute } = buildDownloadUrl(ticket);
    return res.json({
      url,
      docType,
      docId,
      mimeType: 'application/pdf',
      expiresInSeconds: FILE_TICKET_TTL_SEC,
      oneTimeUse: true,
      ...(absolute ? {} : { warning: 'PUBLIC_BASE_URL belum diatur: url relatif, tambahkan alamat publik aplikasi di depannya.' }),
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /attachments/pdf-link', 'Gagal membuat tautan PDF.');
  }
});

export default router;
