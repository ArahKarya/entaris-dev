// Unduh dan unggah berkas lewat tiket bertanda tangan (dipakai agen MCP). Dipasang SEBELUM authMiddleware
// karena agen tidak membawa cookie sesi; otorisasi = tiket (pengguna + objek + kedaluwarsa + sekali pakai) DAN
// pemeriksaan ACL pengguna ulang pada saat berkas diambil atau datang. Jejak audit unggahan ditulis di
// services/attachmentUploadLink.ts, karena middleware audit tidak mencakup rute ini.
import { Router, type Request, type Response } from 'express';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getFullPath, contentDisposition } from '../utils/fileStorage';
import { checkAttachmentAccess, isAttachmentRefType } from '../services/attachmentAccess';
import { consumeJti, fileTicketSecret, verifyFileTicket } from '../services/fileTicket';
import { resolveDocumentPdf } from '../services/documentPdf';
import { openUploadTicket, receiveUpload, UploadRefusedError } from '../services/attachmentUploadLink';
import { handleRouteError } from '../utils/errors';

const router = Router();

const deny = (res: Response, status: number, error: string) => res.status(status).json({ error });

router.get('/dl/:ticket', async (req: Request, res: Response) => {
  try {
    const p = verifyFileTicket(fileTicketSecret(), String(req.params.ticket));
    if (!p) return deny(res, 401, 'Tautan unduh tidak valid atau sudah kedaluwarsa.');

    const user = await prisma.user.findUnique({ where: { id: p.uid }, select: { id: true, role: true, isActive: true } });
    if (!user || !user.isActive) return deny(res, 403, 'Akses ditolak.');
    const actor = { userId: user.id, role: user.role };

    if (p.kind === 'attachment') {
      const att = await prisma.transactionAttachment.findUnique({ where: { id: p.ref } });
      if (!att) return deny(res, 404, 'Lampiran tidak ditemukan.');
      if (!isAttachmentRefType(att.referenceType)) return deny(res, 403, 'Akses ditolak.');
      const access = await checkAttachmentAccess(actor, att.referenceType, att.referenceId, 'view');
      if (!access.ok) return deny(res, access.status, access.error);
      // Sekali pakai: dikonsumsi setelah semua pemeriksaan lolos agar unduhan gagal bisa diulang.
      if (!consumeJti(p.jti, p.exp)) return deny(res, 410, 'Tautan unduh sudah dipakai.');
      res.setHeader('Content-Type', att.mimeType);
      res.setHeader('Content-Disposition', contentDisposition(att.fileName, false));
      res.setHeader('Cache-Control', 'private, no-store');
      // Path ditetapkan server (bukan input pengguna); izinkan dotfiles agar folder data berawalan titik tetap terbaca.
      return res.sendFile(getFullPath(att.filePath), { dotfiles: 'allow' });
    }

    // document-pdf
    const pdf = await resolveDocumentPdf(actor, p.ref);
    if (!pdf.ok) return deny(res, pdf.status, pdf.error);
    if (!consumeJti(p.jti, p.exp)) return deny(res, 410, 'Tautan unduh sudah dipakai.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', contentDisposition(pdf.fileName, false));
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdf.buffer);
  } catch (error) {
    logger.error({ error }, 'GET /files/dl error');
    return deny(res, 500, 'Gagal mengunduh berkas.');
  }
});

/** One raw file, sent with PUT or POST. */
async function upload(req: Request, res: Response) {
  let holder: { uid: string; tokenId: string } | undefined;
  try {
    const ticket = openUploadTicket(String(req.params.ticket));
    holder = { uid: ticket.uid, tokenId: ticket.tokenId };
    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json(await receiveUpload(ticket, req, res));
  } catch (error) {
    if (error instanceof UploadRefusedError) {
      logger.warn({ ...holder, status: error.status, code: error.code, ip: req.ip }, 'AIRA: berkas ke tautan unggah ditolak');
      return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    return handleRouteError(res, error, 'PUT /files/ul', 'Gagal menyimpan berkas. Coba lagi dengan tautan yang sama.');
  }
}
router.put('/ul/:ticket', upload);
router.post('/ul/:ticket', upload);

export default router;
