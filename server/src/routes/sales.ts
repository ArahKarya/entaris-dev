import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { clearable } from '../utils/clearable';
import { CancelReasonSchema, CloseInvoiceRemainderSchema, CreateSalesInvoiceSchema, UpdateInvoiceMetaSchema } from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { assertDateOrder, sameDay } from '../utils/dateOrder';
import { handleRouteError } from '../utils/errors';
import { invoiceTaxSummaryView } from '../services/invoiceTaxSummary';
import { cancelSalesInvoiceInTx } from '../services/invoiceCancellation';
import { submitSalesInvoiceInTx } from '../services/salesInvoiceSubmit';
import { cancelArAdjustmentInTx, closeInvoiceRemainderInTx, smallBalanceLimitOf } from '../services/arAdjustment';
import { needsApproval } from '../services/approvalGate';
import { queueEditApproval } from '../services/approvalEditRequests';
import { foldRefundRowsIntoSources, PAYMENT_ALLOCATION_PAYMENT_SELECT, withCashAccountFlags } from '../services/paymentAllocationDetail';
import { systemAccounts } from '../services/systemAccounts';
import { sumMoney } from '../utils/sumMoney';
import { logger } from '../lib/logger';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildSalesInvoiceWhere,
  DEFAULT_SALES_INVOICE_SORT,
  overdueWhere,
  SALES_INVOICE_SORT_FIELDS,
  salesInvoiceOrderBy,
  summarizeSalesInvoices,
} from '../services/salesInvoiceList';
import { sendExcel } from '../services/exports/excelFile';
import { salesInvoiceExport } from '../services/exports/listExports';
import { requestLanguage } from '../middleware/responseLanguage';
import { DEFAULT_LANGUAGE } from '../utils/language';

const router = Router();

// GET /api/sales/invoices
// Query: page, limit (≤500), status, partyId, startDate, endDate (YYYY-MM-DD),
// search (invoice number / customer name), sort (e.g. "-date", "outstanding").
// → { data, total, page, limit }
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    // Max 500 kept for existing callers that still load a whole list.
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 500 });
    const filter = buildSalesInvoiceWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, SALES_INVOICE_SORT_FIELDS, DEFAULT_SALES_INVOICE_SORT);

    const [invoices, total] = await Promise.all([
      prisma.salesInvoice.findMany({
        where,
        include: {
          customer: true, items: true,
          returns: { where: { status: { not: 'Cancelled' } }, select: { arReducedAmount: true } },
          arAdjustments: { where: { status: { not: 'Cancelled' } }, select: { amount: true } },
        },
        orderBy: salesInvoiceOrderBy(sort),
        skip,
        take,
      }),
      prisma.salesInvoice.count({ where }),
    ]);

    // Attach deductionTotal (E4-R13): each payment's non-cash splits (commission, discount, ...)
    // times the share of the payment that still settles the invoice, rounded per split. The share is
    // the payment's net there (its active rows plus its active refunds' negative rows, plan step 8
    // §2.6, the rule the invoice detail folds by in foldRefundRowsIntoSources) over its amount; a
    // payment refunded off the invoice in full drops out. Cash is an account mapped to CASH, by id
    // (systemAccounts.cashAccountIdsSql, E2-R19). Single batched query.
    const invoiceIds = invoices.map((i) => i.id);
    let deductionMap: Record<string, number> = {};
    if (invoiceIds.length > 0) {
      const notCash = Prisma.sql`ps.account_id NOT IN ${systemAccounts.cashAccountIdsSql()}`;
      const rows = await prisma.$queryRaw<Array<{ invoice_id: string; total: number }>>`
        WITH settled AS (
          SELECT n.invoice_id,
                 CASE WHEN np.payment_type IN ('VendorRefund', 'CustomerRefund') AND np.source_payment_id IS NOT NULL
                      THEN np.source_payment_id ELSE np.id END AS payer_id,
                 SUM(n.allocated_amount) AS net
          FROM payment_allocations n
          JOIN payments np ON np.id = n.payment_id
          WHERE n.invoice_type = 'SalesInvoice'
            AND n.is_cancelled = false
            AND n.invoice_id IN (${Prisma.join(invoiceIds)})
            AND np.status != 'Cancelled'
          GROUP BY 1, 2
        )
        SELECT s.invoice_id::text AS invoice_id,
               COALESCE(SUM(ROUND(ps.amount * s.net / p.amount, 2)), 0)::float AS total
        FROM settled s
        JOIN payments p ON p.id = s.payer_id
        JOIN payment_splits ps ON ps.payment_id = p.id
        WHERE s.net > 0
          AND p.status != 'Cancelled'
          AND p.amount > 0
          AND ${notCash}
        GROUP BY s.invoice_id
      `;
      deductionMap = Object.fromEntries(rows.map((r) => [r.invoice_id, Number(r.total)]));
    }

    // returnedAmount / adjustedAmount: settled without a payment, so the client can tell what was paid.
    const enriched = invoices.map(({ returns, arAdjustments, ...inv }) => ({
      ...inv,
      deductionTotal: deductionMap[inv.id] ?? 0,
      returnedAmount: sumMoney(returns.map((r) => r.arReducedAmount)),
      adjustedAmount: sumMoney(arAdjustments.map((a) => a.amount)),
    }));

    return res.json({ data: enriched, total, page, limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /sales/invoices error');
    return res.status(500).json({ error: 'Gagal mengambil data invoice penjualan.' });
  }
});

// Excel file of every row matching the filters of the list, built here without a row limit (finding 73).
router.get('/export', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const filter = buildSalesInvoiceWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const sort = parseSort(query.sort, SALES_INVOICE_SORT_FIELDS, DEFAULT_SALES_INVOICE_SORT);
    return await sendExcel(res, prisma, salesInvoiceExport(filter.where, salesInvoiceOrderBy(sort), requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    return handleRouteError(res, error, 'GET /sales/invoices/export', 'Gagal mengekspor data.');
  }
});

// GET /api/sales/invoices/summary — KPI totals for the same filters as the list
// (status, partyId, startDate, endDate, search). Declared before /:id.
router.get('/summary', async (req, res) => {
  try {
    const filter = buildSalesInvoiceWhere(req.query as Record<string, unknown>);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const [groups, overdue] = await Promise.all([
      prisma.salesInvoice.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
        _sum: { grandTotal: true, outstanding: true },
      }),
      prisma.salesInvoice.aggregate({
        where: { AND: [where, overdueWhere(new Date())] },
        _count: { _all: true },
        _sum: { outstanding: true },
      }),
    ]);
    return res.json(summarizeSalesInvoices(groups, overdue));
  } catch (error) {
    logger.error({ error }, 'GET /sales/invoices/summary error');
    return res.status(500).json({ error: 'Gagal menghitung ringkasan invoice penjualan.' });
  }
});

// GET /api/sales/invoices/:id — detail single invoice
router.get('/:id', async (req, res) => {
  try {
    const invoice = await prisma.salesInvoice.findUnique({
      where: { id: req.params.id },
      include: {
        customer: true,
        items: {
          include: {
            serviceItem: { select: { id: true, code: true, name: true } },
            // inventoryItem.averageCost feeds the "Material WAC"
            // basis in margin analysis; unitCostLoaded (already on the line)
            // feeds the "Loaded HPP" basis.
            inventoryItem: { select: { id: true, code: true, name: true, averageCost: true } },
            sourceMovement: {
              select: { id: true, movementNumber: true, date: true, referenceNumber: true },
            },
            deliveryOrderItem: {
              select: {
                id: true,
                deliveryOrder: { select: { id: true, doNumber: true, date: true } },
              },
            },
          },
        },
        user: { select: { id: true, fullName: true } },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });

    // Get payment allocations for this invoice — with splits so the PDF can
    // break down cash vs. non-cash portions (commission, discount, etc).
    // Each payment's net settlement: a refund's negative row is subtracted from its source's row.
    // Accounts carry isCash (CASH role) so the client tells cash from deductions (E4-R13).
    const allocations = withCashAccountFlags(foldRefundRowsIntoSources(await prisma.paymentAllocation.findMany({
      where: { invoiceType: 'SalesInvoice', invoiceId: invoice.id, isCancelled: false },
      include: { payment: { select: PAYMENT_ALLOCATION_PAYMENT_SELECT } },
      orderBy: { payment: { date: 'asc' } },
    })), await systemAccounts.getCashAccountIds());

    // Get customer deposit applications for this invoice
    // Sertakan yang dibatalkan juga (read-only) agar riwayat/kronologi
    // pembayaran lengkap terlihat di UI.
    const depositApplications = await prisma.customerDepositApplication.findMany({
      where: { salesInvoiceId: invoice.id },
      include: { depositPayment: { select: { id: true, paymentNumber: true, date: true, amount: true } } },
      orderBy: { appliedAt: 'asc' },
    });

    // Receivable adjustments (close remainder, E4-R15), cancelled ones included for the history, and
    // the limit the close button checks against.
    const arAdjustments = await prisma.arAdjustment.findMany({
      where: { salesInvoiceId: invoice.id },
      select: { id: true, adjustmentNumber: true, date: true, amount: true, status: true, reason: true, account: { select: { accountNumber: true, name: true } } },
      orderBy: { adjustmentNumber: 'asc' },
    });
    // Returns, cancelled ones included for the history: `arReducedAmount` settled part of the invoice
    // without a payment, `creditCreatedAmount` became a Customer credit.
    const salesReturns = await prisma.salesReturn.findMany({
      where: { salesInvoiceId: invoice.id },
      select: { id: true, returnNumber: true, date: true, status: true, arReducedAmount: true, creditCreatedAmount: true },
      orderBy: { returnNumber: 'asc' },
    });
    const closeRemainderLimit = (await smallBalanceLimitOf(prisma)).toFixed(2);

    return res.json({ ...invoice, taxSummary: invoiceTaxSummaryView('sales', invoice), paymentAllocations: allocations, depositApplications, arAdjustments, salesReturns, closeRemainderLimit });
  } catch (error) {
    logger.error({ error }, 'GET /sales/invoices/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail invoice.' });
  }
});

// POST /api/sales/invoices — create sales invoice.
// Heavy lifting (validation, multi-account JE, stock, COGS) is in
// services/salesInvoiceSubmit.ts. This handler is a thin controller.
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateSalesInvoiceSchema, req.body, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction(
      (tx) => submitSalesInvoiceInTx(tx, body, req.user!.userId),
      { timeout: 15000 },
    );
    return res.status(201).json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /sales/invoices', 'Gagal menyimpan invoice penjualan.');
  }
});


// PUT /api/sales/invoices/:id — edit invoice (notes, dueDate, terms)
router.put('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdateInvoiceMetaSchema, req.body, res);
  if (!body) return;
  try {
    const invoice = await prisma.salesInvoice.findUnique({ where: { id: req.params.id as string } });
    if (!invoice) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });
    if (invoice.status === 'Cancelled') return res.status(400).json({ error: 'Invoice sudah dibatalkan, tidak bisa diedit.' });

    // A stored wrong order stays editable: only a changed due date is judged.
    if (body.dueDate !== undefined && !sameDay(body.dueDate, invoice.dueDate)) {
      assertDateOrder('invoiceDue', invoice.date, body.dueDate);
    }
    const data: Prisma.SalesInvoiceUpdateInput = {};
    if (body.notes !== undefined) data.notes = clearable(body.notes);
    if (body.dueDate !== undefined) data.dueDate = body.dueDate ? new Date(body.dueDate) : null;
    if (body.terms !== undefined) data.terms = clearable(body.terms);

    const updated = await prisma.salesInvoice.update({ where: { id: invoice.id }, data });
    return res.json(updated);
  } catch (error: any) {
    return handleRouteError(res, error, 'PUT /sales/invoices/:id', 'Gagal memperbarui invoice.');
  }
});

// POST /api/sales/invoices/:id/cancel — cancel sales invoice
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction(
      (tx) => cancelSalesInvoiceInTx(tx, req.params.id as string, cancelTrail(req.user!.userId, body.reason)),
      { timeout: 15000 },
    );
    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /sales/invoices/:id/cancel', 'Gagal membatalkan invoice.');
  }
});

// POST /api/sales/invoices/:id/close-remainder — close a small remainder with a receivable
// adjustment (E4-R15): DR Pembulatan / CR Piutang for the whole outstanding, at most the company
// limit. Body { date?, amount?, reason? }. A role without approval.bypass only queues it (202,
// SalesInvoiceCloseRemainder): a new financial action on an existing document.
router.post('/:id/close-remainder', async (req: AuthRequest, res) => {
  const body = validateBody(CloseInvoiceRemainderSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    if (await needsApproval(req.user!.role)) {
      const q = await queueEditApproval(prisma, {
        documentType: 'SalesInvoiceCloseRemainder', targetId: req.params.id as string, body, rawBody: req.body ?? {}, userId: req.user!.userId, session: req.user,
      });
      return q.ok ? res.status(q.status).json(q.body) : res.status(q.status).json({ error: q.error, ...(q.code ? { code: q.code } : {}) });
    }
    const result = await prisma.$transaction(
      (tx) => closeInvoiceRemainderInTx(tx, req.params.id as string, body, req.user!.userId),
      { timeout: 15000 },
    );
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /sales/invoices/:id/close-remainder', 'Gagal menutup sisa tagihan.');
  }
});

// POST /api/sales/invoices/:id/close-remainder/:adjustmentId/cancel — cancel a receivable
// adjustment: its journal is voided and the invoice owes the amount again.
router.post('/:id/close-remainder/:adjustmentId/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction(
      (tx) => cancelArAdjustmentInTx(tx, req.params.id as string, req.params.adjustmentId as string, cancelTrail(req.user!.userId, body.reason)),
      { timeout: 15000 },
    );
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /sales/invoices/:id/close-remainder/:adjustmentId/cancel', 'Gagal membatalkan penyesuaian piutang.');
  }
});

export default router;
