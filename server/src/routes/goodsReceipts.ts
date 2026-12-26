import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap, requirePerm } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CancelReasonSchema, CreateGoodsReceiptSchema } from '../utils/schemas';
import { handleRouteError } from '../utils/errors';
import { submitGoodsReceiptInTx } from '../services/goodsReceiptSubmit';
import { GR_OVER_RECEIPT_FORBIDDEN } from '../services/purchasing/receiptPoCheck';
import { hasCap } from '../services/permissionService';
import { cancelGoodsReceiptInTx } from '../services/goodsReceiptCancel';
import { logger } from '../lib/logger';
import { negativeStockBypassDenied, negativeStockForbiddenBody } from '../utils/negativeStockGate';
import { parseDateParam, parseListPaging, parseSort } from '../utils/listQuery';
import { PO_BILLING_TERMS_SELECT, waitingInvoiceRequests, withInvoiceHints } from '../services/purchasing/pendingReceiptHints';
import { listLandedTargets } from '../services/purchaseLandedTargets';
import {
  buildGoodsReceiptWhere,
  DEFAULT_GOODS_RECEIPT_SORT,
  GOODS_RECEIPT_SORT_FIELDS,
  goodsReceiptOrderBy,
  withUnbilledLines,
} from '../services/goodsReceiptList';

const router = Router();

/** Minimum length of the reason for receiving past a PO (same as the negative-stock reason). */
const OVER_RECEIPT_REASON_MIN = 10;

// GET / list
// Query: page, limit (≤200), status (see services/goodsReceiptList), partyId,
// startDate, endDate (YYYY-MM-DD), search (STT / supplier / no. mobil / PO),
// includeLegacy, sort (e.g. "-date"). → { data, total, page, limit }
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const filter = buildGoodsReceiptWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, GOODS_RECEIPT_SORT_FIELDS, DEFAULT_GOODS_RECEIPT_SORT);

    const [data, total] = await Promise.all([
      prisma.goodsReceipt.findMany({
        where,
        include: {
          supplier: { select: { id: true, name: true } },
          invoice: { select: { id: true, invoiceNumber: true } },
          purchaseOrder: { select: { id: true, poNumber: true } },
          _count: { select: { items: true } },
        },
        orderBy: goodsReceiptOrderBy(sort),
        skip,
        take,
      }),
      prisma.goodsReceipt.count({ where }),
    ]);

    return res.json({ data, total, page, limit: take });
  } catch (error) {
    return handleRouteError(res, error, 'GET /goods-receipts', 'Gagal mengambil daftar STT.');
  }
});

// GET /pending: for PI modal to pick STT with something left to bill (Unbilled or Partial, E5-R12)
router.get('/pending', async (req, res) => {
  try {
    const { partyId } = req.query;
    if (!partyId || typeof partyId !== 'string') {
      return res.status(400).json({ error: 'partyId wajib diisi.' });
    }
    const data = await prisma.goodsReceipt.findMany({
      where: {
        partyId,
        status: 'Submitted',
        billingStatus: { not: 'Billed' },
        isLegacyBackfill: false,
        // STT barang titipan (repros) tidak pernah di-invoice ke PI.
        isCustomerOwned: false,
      },
      include: {
        items: { include: { inventoryItem: true, warehouse: true, purchaseOrderItem: { select: PO_BILLING_TERMS_SELECT } } },
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { date: 'asc' },
    });
    const waiting = await waitingInvoiceRequests(prisma, partyId);
    return res.json({ data: data.map((stt) => withInvoiceHints(withUnbilledLines(stt), waiting)) });
  } catch (error) {
    return handleRouteError(res, error, 'GET /goods-receipts/pending', 'Gagal mengambil STT yang belum ditagih.');
  }
});

// GET /landed-targets: STT lines of any Supplier a landed-cost line of a purchase invoice may be
// spread over (E5-R14, PR-7.11b). Query: date (invoice date, YYYY-MM-DD: STTs on or before it),
// partyId (the STT's Supplier), search (STT number / item name), limit (≤200). → { data }
// Besides goods_receipt view (the mount), purchase_invoice view: it lists every Supplier's STTs
// for an invoice line.
router.get('/landed-targets', requirePerm('purchase_invoice'), async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const date = parseDateParam(query.date);
    if (date === null) return res.status(400).json({ error: 'Format tanggal tidak valid (YYYY-MM-DD).' });
    const { limit } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const data = await listLandedTargets(prisma, {
      date,
      partyId: typeof query.partyId === 'string' && query.partyId ? query.partyId : undefined,
      search: typeof query.search === 'string' ? query.search : undefined,
      limit,
    });
    return res.json({ data });
  } catch (error) {
    return handleRouteError(res, error, 'GET /goods-receipts/landed-targets', 'Gagal mengambil STT tujuan biaya perolehan.');
  }
});

// GET /:id detail
router.get('/:id', async (req, res) => {
  try {
    const gr = await prisma.goodsReceipt.findUnique({
      where: { id: req.params.id as string },
      include: {
        items: {
          include: {
            inventoryItem: true,
            warehouse: true,
            stockMovement: true,
            purchaseOrderItem: true,
            // Landed cost this line takes from purchase invoices (E5-R14), cancelled ones included, oldest first.
            landedAllocations: {
              select: {
                id: true, basis: true, amount: true, isCancelled: true, createdAt: true,
                revision: { select: { seq: true } },
                purchaseInvoiceItem: { select: { itemName: true } },
                purchaseInvoice: { select: { id: true, invoiceNumber: true, status: true, date: true, supplier: { select: { id: true, name: true } } } },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
        },
        supplier: true,
        invoice: { select: { id: true, invoiceNumber: true, status: true, grandTotal: true } },
        purchaseOrder: { select: { id: true, poNumber: true, date: true } },
        user: { select: { id: true, fullName: true } },
      },
    });
    if (!gr) return res.status(404).json({ error: 'STT tidak ditemukan.' });
    return res.json(gr);
  } catch (error) {
    return handleRouteError(res, error, 'GET /goods-receipts/:id', 'Gagal mengambil detail STT.');
  }
});

// POST / submit
router.post('/', async (req: AuthRequest, res) => {
  const parsed = validateBody(CreateGoodsReceiptSchema, req.body, res);
  if (!parsed) return;
  const { overReceiptReason: rawReason, ...body } = parsed;

  try {
    // Receiving past the PO (owner decision #6): approval.bypass and a reason; staff ask for the PO to be changed.
    const overReceiptReason = rawReason?.trim() || null;
    if (overReceiptReason !== null && overReceiptReason.length < OVER_RECEIPT_REASON_MIN) {
      return res.status(400).json({ error: 'Alasan menerima melebihi PO wajib diisi (minimal 10 karakter).' });
    }
    if (overReceiptReason !== null && !(await hasCap(req.user!.role, 'approval.bypass'))) {
      return res.status(403).json({ error: 'Anda tidak berwenang menerima barang melebihi PO.', code: GR_OVER_RECEIPT_FORBIDDEN });
    }
    const result = await prisma.$transaction(
      (tx) => submitGoodsReceiptInTx(tx, body, req.user!.userId, overReceiptReason ? { overReceipt: { reason: overReceiptReason } } : {}),
      { timeout: 30000 },
    );
    logger.info({ sttId: result.id, userId: req.user!.userId }, 'Goods receipt submitted via API');
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /goods-receipts', 'Gagal membuat STT.');
  }
});

// POST /:id/cancel
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  try {
    const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
    if (!body) return;
    const allowNegativeStock = req.body?.allowNegativeStock === true;
    const negativeStockReason = typeof req.body?.negativeStockReason === 'string' ? req.body.negativeStockReason : null;
    if (allowNegativeStock && (!negativeStockReason || negativeStockReason.trim().length < 10)) {
      return res.status(400).json({ error: 'Alasan stok minus wajib diisi (minimal 10 karakter).' });
    }
    if (await negativeStockBypassDenied(req.user!.role, allowNegativeStock)) {
      return res.status(403).json(negativeStockForbiddenBody());
    }
    const result = await prisma.$transaction(
      (tx) => cancelGoodsReceiptInTx(tx, req.params.id as string, req.user!.userId, { allowNegativeStock, negativeStockReason, reason: body.reason }),
      { timeout: 30000 },
    );
    logger.info({ sttId: result.id, userId: req.user!.userId }, 'Goods receipt cancelled via API');
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /goods-receipts/:id/cancel', 'Gagal membatalkan STT.');
  }
});

export default router;
