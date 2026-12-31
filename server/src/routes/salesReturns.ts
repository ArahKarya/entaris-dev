import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CancelReasonSchema, CreateSalesReturnSchema } from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { handleRouteError } from '../utils/errors';
import { estimateSalesReturnAmount, submitSalesReturnInTx } from '../services/salesReturnSubmit';
import { invoiceReturn, isDeliveryReturn, planSalesReturnInTx, salesReturnPreviewBody } from '../services/salesReturnPlan';
import { deliveryReturnPreviewBody, planDeliveryReturnInTx } from '../services/salesReturnDeliveryPlan';
import { deliveryReturnEligible, deliveryReturnSources } from '../services/salesReturnDeliveryList';
import { cancelSalesReturnInTx } from '../services/salesReturnCancel';
import { negativeStockBypassDenied, negativeStockForbiddenBody } from '../utils/negativeStockGate';
import { needsApproval, queueApproval, approvalsLink } from '../services/approvalGate';
import { viaAiraNote } from '../services/approvalOrigin';
import { notifyApprovers } from '../services/approvalNotice';
import { logger } from '../lib/logger';
import { parseListPaging, parseSort } from '../utils/listQuery';
import { hasCap } from '../services/permissionService';
import { listWaitingSalesReturns, SALES_RETURN_WAITING } from '../services/salesReturnWaiting';
import { salesReturnSources } from '../services/returnSources';
import {
  buildSalesReturnWhere,
  DEFAULT_SALES_RETURN_SORT,
  SALES_RETURN_SORT_FIELDS,
  salesReturnOrderBy,
} from '../services/salesReturnList';

const router = Router();

// GET /api/sales-returns — list
// Query: page, limit (default 50, ≤200), status, partyId, salesInvoiceId,
// startDate/endDate (YYYY-MM-DD), search (return / customer / invoice / Surat Jalan number),
// sort (date | returnNumber | customer | totalReturn, "-" = desc; default -date)
// → { data, total, page, limit }
// status=PendingApproval: returns still waiting for a decision (services/salesReturnWaiting.ts), without a number.
router.get('/', async (req: AuthRequest, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    if (query.status === SALES_RETURN_WAITING) {
      const viewer = { userId: req.user!.userId, ownOnly: !(await hasCap(req.user!.role, 'approval.view_all')) };
      const waiting = await listWaitingSalesReturns(prisma, query, viewer, { skip, limit: take });
      if ('error' in waiting) return res.status(400).json({ error: waiting.error });
      return res.json({ ...waiting, page, limit: take });
    }
    const filter = buildSalesReturnWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, SALES_RETURN_SORT_FIELDS, DEFAULT_SALES_RETURN_SORT);

    const [data, total] = await Promise.all([
      prisma.salesReturn.findMany({
        where,
        include: {
          customer: { select: { id: true, name: true } },
          salesInvoice: { select: { id: true, invoiceNumber: true } },
          deliveryOrder: { select: { id: true, doNumber: true, noteType: true } },
          items: true,
        },
        orderBy: salesReturnOrderBy(sort),
        skip,
        take,
      }),
      prisma.salesReturn.count({ where }),
    ]);
    return res.json({ data, total, page, limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /sales-returns error');
    return res.status(500).json({ error: 'Gagal mengambil data retur penjualan.' });
  }
});

// GET /api/sales-returns/invoices — invoices a return can come from (not Draft or Cancelled).
// Query: search (invoice number / customer), page, limit (default 50, ≤200)
// source=delivery: Surat Jalan with goods no Invoice bills yet instead; status is null, noteType is added.
// → { data: [{ id, number, date, status, party }], total, page, limit }
router.get('/invoices', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    return res.json(await (query.source === 'delivery' ? deliveryReturnSources(prisma, query) : salesReturnSources(prisma, query)));
  } catch (error) {
    logger.error({ error }, 'GET /sales-returns/invoices error');
    return res.status(500).json({ error: 'Gagal mengambil daftar Invoice untuk retur.' });
  }
});

// GET /api/sales-returns/eligible/:invoiceId — invoice lines + remaining returnable qty
router.get('/eligible/:invoiceId', async (req, res) => {
  try {
    const invoice = await prisma.salesInvoice.findUnique({
      where: { id: req.params.invoiceId as string },
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: {
            inventoryItem: { select: { id: true, name: true } },
            warehouse: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });

    const prior = await prisma.salesReturnItem.groupBy({
      by: ['salesInvoiceItemId'],
      where: {
        salesInvoiceItemId: { in: invoice.items.map((i) => i.id) },
        salesReturn: { status: { not: 'Cancelled' } },
      },
      _sum: { quantity: true },
    });
    const returnedMap = new Map(prior.map((r) => [r.salesInvoiceItemId, Number(r._sum.quantity ?? 0)]));

    const lines = invoice.items.map((it) => {
      const returned = returnedMap.get(it.id) ?? 0;
      const remaining = Number(it.quantity) - returned;
      return {
        salesInvoiceItemId: it.id,
        itemName: it.itemName,
        inventoryItemId: it.inventoryItemId,
        isInventory: !!it.inventoryItemId,
        warehouseId: it.warehouseId,
        warehouseName: it.warehouse?.name ?? null,
        unit: it.unit,
        rate: Number(it.rate),
        discount: Number(it.discount),
        taxPct: Number(it.taxPct),
        quantity: Number(it.quantity),
        alreadyReturned: returned,
        remaining,
      };
    });

    return res.json({
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status,
        outstanding: Number(invoice.outstanding),
        grandTotal: Number(invoice.grandTotal),
        customer: invoice.customer,
      },
      lines,
    });
  } catch (error) {
    logger.error({ error }, 'GET /sales-returns/eligible error');
    return res.status(500).json({ error: 'Gagal mengambil baris invoice untuk retur.' });
  }
});

// GET /api/sales-returns/eligible-delivery/:deliveryOrderId — note lines + quantity not billed, returned or closed yet
router.get('/eligible-delivery/:deliveryOrderId', async (req, res) => {
  try {
    const eligible = await deliveryReturnEligible(prisma, req.params.deliveryOrderId as string);
    if (!eligible) return res.status(404).json({ error: 'Surat Jalan tidak ditemukan.' });
    return res.json(eligible);
  } catch (error) {
    logger.error({ error }, 'GET /sales-returns/eligible-delivery error');
    return res.status(500).json({ error: 'Gagal mengambil baris Surat Jalan untuk retur.' });
  }
});

// GET /api/sales-returns/:id — detail. A return before billing has only a cost journal, so that one is `journal`.
router.get('/:id', async (req, res) => {
  try {
    const ret = await prisma.salesReturn.findUnique({
      where: { id: req.params.id as string },
      include: {
        customer: true,
        salesInvoice: { select: { id: true, invoiceNumber: true, date: true, grandTotal: true, outstanding: true } },
        deliveryOrder: { select: { id: true, doNumber: true, date: true, noteType: true } },
        items: { orderBy: { id: 'asc' } },
      },
    });
    if (!ret) return res.status(404).json({ error: 'Retur tidak ditemukan.' });

    const journal = await prisma.journalEntry.findFirst({
      where: { entryNumber: { in: [`JV-${ret.returnNumber}`, ...(ret.deliveryOrderId ? [`JV-COGS-${ret.returnNumber}`] : [])] } },
      include: { items: { include: { account: { select: { id: true, accountNumber: true, name: true } } } } },
    });
    return res.json({ ...ret, journal: journal || null });
  } catch (error) {
    logger.error({ error }, 'GET /sales-returns/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail retur.' });
  }
});

// POST /api/sales-returns: create (approval-gated for roles without approval.bypass)
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateSalesReturnSchema, req.body, res);
  if (!body) return;

  try {
    if (await needsApproval(req.user!.role)) {
      const request = await prisma.$transaction(async (tx) =>
        queueApproval(tx, {
          documentType: 'SalesReturn',
          payload: req.body,
          // Shown to the approver: the preview's total, or the cost of goods not billed yet; recomputed at approval.
          amount: await estimateSalesReturnAmount(tx, invoiceReturn(body)),
          requestedBy: req.user!.userId,
          session: req.user,
          label: 'Retur Penjualan (menunggu approval)',
        }),
      );
      const requester = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { fullName: true } });
      const link = approvalsLink(request.id);
      await notifyApprovers(request, {
        title: '🔔 Persetujuan: Retur Penjualan',
        message: `Retur Penjualan senilai Rp ${Number(request.amount).toLocaleString('id-ID')} dari ${requester?.fullName ?? 'staf'}${viaAiraNote(req.user)} menunggu persetujuan Anda.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
      });
      return res.status(202).json({ pendingApproval: true, request, message: 'Retur menunggu persetujuan manajer sebelum diproses.' });
    }

    const result = await prisma.$transaction(
      (tx) => submitSalesReturnInTx(tx, invoiceReturn(body), req.user!.userId),
      { timeout: 30000 },
    );
    return res.status(201).json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /sales-returns', 'Gagal menyimpan retur penjualan.');
  }
});

// POST /api/sales-returns/preview: the values a return would post now (E4-R5), nothing saved.
// Same body and refusals as POST /; the values of a return queued for approval come from the same plan.
// A return of a Surat Jalan answers { deliveryOrder, freeGoods, lines, stockValue, taxAmount }.
router.post('/preview', async (req: AuthRequest, res) => {
  const body = validateBody(CreateSalesReturnSchema, req.body, res);
  if (!body) return;
  try {
    const input = invoiceReturn(body);
    return res.json(await prisma.$transaction<unknown>(async (tx) => (isDeliveryReturn(input)
      ? deliveryReturnPreviewBody(await planDeliveryReturnInTx(tx, input, { lock: false }))
      : salesReturnPreviewBody(await planSalesReturnInTx(tx, input, { lock: false })))));
  } catch (error: unknown) {
    return handleRouteError(res, error, 'POST /sales-returns/preview', 'Gagal menghitung pratinjau retur penjualan.');
  }
});

// POST /api/sales-returns/:id/cancel (requires the doc.cancel capability)
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    // The returned goods may have left the warehouse again; taking them out anyway needs the bypass.
    const allowNegativeStock = req.body?.allowNegativeStock === true;
    const negativeStockReason = typeof req.body?.negativeStockReason === 'string' ? req.body.negativeStockReason : null;
    if (allowNegativeStock && (!negativeStockReason || negativeStockReason.trim().length < 10)) {
      return res.status(400).json({ error: 'Alasan stok minus wajib diisi (minimal 10 karakter).' });
    }
    if (await negativeStockBypassDenied(req.user!.role, allowNegativeStock)) {
      return res.status(403).json(negativeStockForbiddenBody());
    }
    const result = await prisma.$transaction(
      (tx) => cancelSalesReturnInTx(tx, req.params.id as string, cancelTrail(req.user!.userId, body.reason), { allowNegativeStock, negativeStockReason }),
      { timeout: 30000 },
    );
    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /sales-returns/:id/cancel', 'Gagal membatalkan retur.');
  }
});

export default router;
