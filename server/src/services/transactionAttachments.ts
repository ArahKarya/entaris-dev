// Lampiran dokumen transaksi (tabel transaction_attachments): logika bersama untuk jalur multipart (UI)
// dan jalur JSON (MCP: base64 / salin dari lampiran chat). Satu pintu validasi supaya aturan tidak bercabang.
import type { Prisma, TransactionAttachment } from '@prisma/client';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { EDITABLE_STATUSES } from '../utils/cashBookRules';
import { BusinessError } from '../utils/errors';
import { deleteAttachment, detectMimeFromMagicBytes } from '../utils/fileStorage';
import type { AttachmentRefType } from './attachmentAccess';
import { cleanFileName, storeAndRecord, type AttachmentAudit, type IncomingPrFile } from './paymentRequestAttachments';

export const TX_MAX_FILE_SIZE = 5 * 1024 * 1024;
export const TX_MAX_FILES_PER_DOCUMENT = 5;

export type IncomingTxFile = IncomingPrFile;

type Db = Prisma.TransactionClient;
/** What a file belongs to. */
export interface AttachmentRef { type: AttachmentRefType; id: string }

/** Pesan 404 per jenis dokumen; kunci = referenceType. */
const NOT_FOUND: Record<AttachmentRefType, string> = {
  payment: 'Transaksi pembayaran tidak ditemukan.',
  journal: 'Jurnal tidak ditemukan.',
  purchase_invoice: 'Invoice pembelian tidak ditemukan.',
  sales_invoice: 'Invoice penjualan tidak ditemukan.',
  sales_order: 'Pesanan (SO) tidak ditemukan.',
  delivery_order: 'Surat Jalan tidak ditemukan.',
  goods_receipt: 'STT/BPB tidak ditemukan.',
  quotation: 'Penawaran tidak ditemukan.',
  proforma_invoice: 'Proforma Invoice tidak ditemukan.',
  purchase_order: 'Pesanan pembelian (PO) tidak ditemukan.',
  sales_return: 'Retur penjualan tidak ditemukan.',
  purchase_return: 'Retur Pembelian tidak ditemukan.',
  stock_transfer: 'Transfer stok tidak ditemukan.',
  stock_opname: 'Stok opname tidak ditemukan.',
  production_run: 'Produksi tidak ditemukan.',
  fixed_asset: 'Aset tetap tidak ditemukan.',
  cash_book_draft_row: 'Baris draft buku kas tidak ditemukan.',
  approval_request: 'Pengajuan tidak ditemukan.',
};

/** Apakah dokumen induk ada. approval_request dan cash_book_draft_row punya aturan status sendiri (lihat checkReference). */
export async function referenceExists(referenceType: AttachmentRefType, id: string): Promise<boolean> {
  const where = { where: { id }, select: { id: true } } as const;
  switch (referenceType) {
    case 'payment': return !!(await prisma.payment.findUnique(where));
    case 'journal': return !!(await prisma.journalEntry.findUnique(where));
    case 'purchase_invoice': return !!(await prisma.purchaseInvoice.findUnique(where));
    case 'sales_invoice': return !!(await prisma.salesInvoice.findUnique(where));
    case 'sales_order': return !!(await prisma.salesOrder.findUnique(where));
    case 'delivery_order': return !!(await prisma.deliveryOrder.findUnique(where));
    case 'goods_receipt': return !!(await prisma.goodsReceipt.findUnique(where));
    case 'quotation': return !!(await prisma.quotation.findUnique(where));
    case 'proforma_invoice': return !!(await prisma.proformaInvoice.findUnique(where));
    case 'purchase_order': return !!(await prisma.purchaseOrder.findUnique(where));
    case 'sales_return': return !!(await prisma.salesReturn.findUnique(where));
    case 'purchase_return': return !!(await prisma.purchaseReturn.findUnique(where));
    case 'stock_transfer': return !!(await prisma.stockTransfer.findUnique(where));
    case 'stock_opname': return !!(await prisma.stockOpname.findUnique(where));
    case 'production_run': return !!(await prisma.productionRun.findUnique(where));
    case 'fixed_asset': return !!(await prisma.fixedAsset.findUnique(where));
    case 'cash_book_draft_row': return !!(await prisma.cashBookDraftRow.findUnique(where));
    case 'approval_request': return !!(await prisma.approvalRequest.findUnique(where));
  }
}

export type ReferenceCheck = { ok: true } | { ok: false; status: 400 | 404; error: string };

/**
 * Cek dokumen induk ada; untuk approval_request juga pastikan masih bisa diputuskan/direvisi, dan untuk
 * baris draft buku kas bahwa barisnya belum diposting dan drafnya masih bisa diubah.
 */
export async function checkReference(referenceType: AttachmentRefType, id: string, db: Db = prisma): Promise<ReferenceCheck> {
  if (referenceType === 'approval_request') {
    const ar = await db.approvalRequest.findUnique({ where: { id }, select: { status: true } });
    if (!ar) return { ok: false, status: 404, error: NOT_FOUND.approval_request };
    if (!['Pending', 'NeedsRevision'].includes(ar.status)) {
      return { ok: false, status: 400, error: 'Pengajuan sudah diproses; lampirkan ke dokumennya.' };
    }
    return { ok: true };
  }
  if (referenceType === 'cash_book_draft_row') {
    const row = await db.cashBookDraftRow.findUnique({ where: { id }, select: { journalEntryId: true, draft: { select: { status: true } } } });
    if (!row) return { ok: false, status: 404, error: NOT_FOUND.cash_book_draft_row };
    if (row.journalEntryId) return { ok: false, status: 400, error: 'Baris ini sudah diposting; lampirkan ke jurnalnya.' };
    if (!EDITABLE_STATUSES.includes(row.draft.status)) return { ok: false, status: 400, error: 'Draft buku kas ini tidak bisa diubah lagi, jadi tidak bisa diberi lampiran.' };
    return { ok: true };
  }
  if (!(await referenceExists(referenceType, id))) return { ok: false, status: 404, error: NOT_FOUND[referenceType] };
  return { ok: true };
}

/**
 * A file of a request or a draft row moves on when that is approved or posted, and goes with a discarded
 * draft. Holds off such a decision and judges the reference again, so that no file stays behind on it.
 */
async function assertStillOpenInTx(tx: Db, { type, id }: AttachmentRef): Promise<void> {
  if (type === 'approval_request') await tx.$executeRaw`SELECT 1 FROM approval_requests WHERE id = ${id} FOR SHARE`;
  // The row is read after the lock is granted: posting writes it while it holds the draft.
  else await tx.$executeRaw`SELECT 1 FROM cash_book_drafts WHERE id = (SELECT draft_id FROM cash_book_draft_rows WHERE id = ${id}) FOR SHARE`;
  const open = await checkReference(type, id, tx);
  if (!open.ok) throw new BusinessError(open.error);
}

/** Validasi (jumlah, kosong, ukuran, jenis via magic byte) lalu simpan. Tidak menyimpan apa pun bila ada yang gagal. */
export async function addTransactionAttachments(
  referenceType: AttachmentRefType,
  referenceId: string,
  uploadedBy: string,
  files: IncomingTxFile[],
  audit?: AttachmentAudit<TransactionAttachment>,
): Promise<TransactionAttachment[]> {
  if (files.length === 0) throw new BusinessError('Tidak ada file yang diupload.');
  const existing = await prisma.transactionAttachment.count({ where: { referenceType, referenceId } });
  if (existing + files.length > TX_MAX_FILES_PER_DOCUMENT) {
    throw new BusinessError(`Maksimal ${TX_MAX_FILES_PER_DOCUMENT} file per transaksi. Saat ini sudah ada ${existing} file.`);
  }
  for (const f of files) {
    if (f.buffer.length === 0) throw new BusinessError(`File "${f.originalname}" kosong.`);
    if (f.buffer.length > TX_MAX_FILE_SIZE) throw new BusinessError('Ukuran file maksimal 5 MB.');
    const detected = detectMimeFromMagicBytes(f.buffer);
    if (!detected) throw new BusinessError(`File "${f.originalname}" tidak dikenali sebagai JPG/PNG/WebP/PDF (magic-byte mismatch).`);
    if (detected !== f.mimetype) {
      throw new BusinessError(`File "${f.originalname}" Content-Type (${f.mimetype}) tidak cocok dengan isi file (${detected}).`);
    }
  }
  const movesOn = referenceType === 'approval_request' || referenceType === 'cash_book_draft_row';
  const out: TransactionAttachment[] = [];
  for (const f of files) {
    out.push(
      await storeAndRecord(f, async (db, saved) => {
        if (movesOn) await assertStillOpenInTx(db, { type: referenceType, id: referenceId });
        return db.transactionAttachment.create({
          data: {
            referenceType,
            referenceId,
            fileName: cleanFileName(f.originalname),
            storedName: saved.storedName,
            mimeType: saved.mimeType,
            fileSize: saved.fileSize,
            filePath: saved.filePath,
            uploadedBy,
          },
        });
      }, ({ storedName }) => prisma.transactionAttachment.findFirst({ where: { referenceType, referenceId, storedName } }), audit, movesOn || !!audit),
    );
  }
  return out;
}

/** Hands the files of `from` to another document. Returns how many. */
export async function moveAttachments(db: Db, from: AttachmentRef, to: AttachmentRef): Promise<number> {
  const moved = await db.transactionAttachment.updateMany({
    where: { referenceType: from.type, referenceId: from.id },
    data: { referenceType: to.type, referenceId: to.id },
  });
  return moved.count;
}

/** Deletes files whose rows are gone, once that has been committed. A file that stays behind is logged. */
export async function deleteStoredFiles(filePaths: readonly string[]): Promise<void> {
  for (const filePath of filePaths) {
    await deleteAttachment(filePath).catch((err) => logger.warn({ err, filePath }, 'File of a removed attachment could not be deleted'));
  }
}
