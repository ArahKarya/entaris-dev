// Retur Pembelian (purchase return, E5-R15), mounted at /api/purchase/returns behind
// requirePerm('purchase_return'). Posting and its rules live in services/purchaseReturnSubmit.ts
// and services/purchaseReturnCancel.ts; this file only reads, gates and answers.
import { Router } from 'express';
import type { ApprovalRequest } from '@prisma/client';
import type Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CancelReasonSchema, CreatePurchaseReturnSchema } from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { handleRouteError } from '../utils/errors';
import { logger } from '../lib/logger';
import { parseListPaging, parseSort } from '../utils/listQuery';
import { previewPurchaseReturnInTx, submitPurchaseReturnInTx } from '../services/purchaseReturnSubmit';
import { cancelPurchaseReturnInTx } from '../services/purchaseReturnCancel';
import { purchaseReturnEligible } from '../services/purchaseReturnEligible';
import { needsApproval, queueApproval, approvalsLink } from '../services/approvalGate';
import { viaAiraNote, type RequestSession } from '../services/approvalOrigin';
import { notifyApprovers } from '../services/approvalNotice';
import { purchaseReturnSources } from '../services/returnSources';
import {
  buildPurchaseReturnWhere,
  DEFAULT_PURCHASE_RETURN_SORT,
  PURCHASE_RETURN_SORT_FIELDS,
  purchaseReturnOrderBy,
} from '../services/purchaseReturnList';

const router = Router();

// GET /api/purchase/returns — list
// Query: page, limit (default 50, ≤200), status, partyId, purchaseInvoiceId, goodsReceiptId,
// startDate/endDate (YYYY-MM-DD), search (return / Supplier / Invoice / STT number),
// sort (date | returnNumber | supplier, "-" = desc; default -date) → { data, total, page, limit }
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const filter = buildPurchaseReturnWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, PURCHASE_RETURN_SORT_FIELDS, DEFAULT_PURCHASE_RETURN_SORT);
    const [data, total] = await Promise.all([
      prisma.purchaseReturn.findMany({
        where,
        include: {
          supplier: { select: { id: true, name: true } },
          purchaseInvoice: { select: { id: true, invoiceNumber: true } },
          goodsReceipt: { select: { id: true, sttNumber: true } },
          items: true,
        },
        orderBy: purchaseReturnOrderBy(sort),
        skip,
        take,
      }),
      prisma.purchaseReturn.count({ where }),
    ]);
    return res.json({ data, total, page, limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /purchase/returns error');
    return res.status(500).json({ error: 'Gagal mengambil data retur pembelian.' });
  }
});

// GET /api/purchase/returns/sources — documents a return can come from. kind=invoice (default): purchase
// invoices, not Draft or Cancelled; kind=receipt: STT with something left to bill.
// Query: search (number / Supplier; STT also by truck and PO number), page, limit (default 50, ≤200)
// → { data: [{ id, number, date, status, party }], total, page, limit }
router.get('/sources', async (req, res) => {
  try {
    const sources = await purchaseReturnSources(prisma, req.query as Record<string, unknown>);
    if (!sources) return res.status(400).json({ error: 'Parameter kind harus invoice atau receipt.' });
    return res.json(sources);
  } catch (error) {
    logger.error({ error }, 'GET /purchase/returns/sources error');
    return res.status(500).json({ error: 'Gagal mengambil daftar sumber retur.' });
  }
});

// GET /api/purchase/returns/eligible/:sourceId — a purchase invoice or STT id: its lines with the
// quantity left to return and the payable value per unit (the submit checks them again under lock).
router.get('/eligible/:sourceId', async (req, res) => {
  try {
    const eligible = await purchaseReturnEligible(prisma, req.params.sourceId as string);
    if (!eligible) return res.status(404).json({ error: 'Invoice pembelian atau STT tidak ditemukan.' });
    return res.json(eligible);
  } catch (error) {
    logger.error({ error }, 'GET /purchase/returns/eligible error');
    return res.status(500).json({ error: 'Gagal mengambil baris yang bisa diretur.' });
  }
});

// GET /api/purchase/returns/:id — detail + journal JV-<RB>
router.get('/:id', async (req, res) => {
  try {
    const ret = await prisma.purchaseReturn.findUnique({
      where: { id: req.params.id as string },
      include: {
        supplier: { select: { id: true, name: true } },
        purchaseInvoice: { select: { id: true, invoiceNumber: true, status: true, grandTotal: true, outstanding: true } },
        goodsReceipt: { select: { id: true, sttNumber: true, status: true, billingStatus: true } },
        vendorDeposit: { select: { id: true, paymentNumber: true, amount: true, status: true, refundedAmount: true } },
        items: { include: { warehouse: { select: { id: true, name: true } } } },
      },
    });
    if (!ret) return res.status(404).json({ error: 'Retur Pembelian tidak ditemukan.' });
    const journal = await prisma.journalEntry.findUnique({
      where: { entryNumber: `JV-${ret.returnNumber}` },
      include: { items: { include: { account: { select: { id: true, accountNumber: true, name: true } } } } },
    });
    return res.json({ ...ret, journal: journal ?? null });
  } catch (error) {
    logger.error({ error }, 'GET /purchase/returns/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail retur pembelian.' });
  }
});

async function notifyQueued(request: ApprovalRequest, preview: { amount: Decimal; sourceNumber: string }, session: RequestSession): Promise<void> {
  const { userId } = session;
  const requester = await prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } });
  const link = approvalsLink(request.id);
  await notifyApprovers(request, {
    title: '🔔 Persetujuan: Retur Pembelian',
    message: `Retur Pembelian ${preview.sourceNumber} senilai Rp ${preview.amount.toNumber().toLocaleString('id-ID')} dari ${requester?.fullName ?? 'staf'}${viaAiraNote(session)} menunggu persetujuan Anda.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
  });
}

// POST /api/purchase/returns — create. Roles without approval.bypass queue an ApprovalRequest
// (202) after the same checks as the submit except stock (owner decision #19); the return is
// posted when approved, with values recomputed from the source then.
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreatePurchaseReturnSchema, req.body, res);
  if (!body) return;
  try {
    if (await needsApproval(req.user!.role)) {
      const { request, preview } = await prisma.$transaction(async (tx) => {
        const preview = await previewPurchaseReturnInTx(tx, body);
        const request = await queueApproval(tx, {
          documentType: 'PurchaseReturn',
          payload: body,
          amount: preview.amount.toNumber(),
          requestedBy: req.user!.userId,
          session: req.user,
          label: `Retur Pembelian ${preview.sourceNumber} (menunggu approval)`,
        });
        return { request, preview };
      });
      await notifyQueued(request, preview, req.user!);
      return res.status(202).json({ pendingApproval: true, request, message: 'Retur menunggu persetujuan manajer sebelum diproses.' });
    }
    const result = await prisma.$transaction(
      (tx) => submitPurchaseReturnInTx(tx, body, req.user!.userId),
      { timeout: 30000 },
    );
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /purchase/returns', 'Gagal menyimpan retur pembelian.');
  }
});

// POST /api/purchase/returns/:id/cancel (requires the doc.cancel capability). The goods come back
// in, so no negative-stock bypass is involved.
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const exists = await prisma.purchaseReturn.findUnique({ where: { id: req.params.id as string }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: 'Retur Pembelian tidak ditemukan.' });
    const result = await prisma.$transaction(
      (tx) => cancelPurchaseReturnInTx(tx, exists.id, req.user!.userId, cancelTrail(req.user!.userId, body.reason)),
      { timeout: 30000 },
    );
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /purchase/returns/:id/cancel', 'Gagal membatalkan retur pembelian.');
  }
});

export default router;
