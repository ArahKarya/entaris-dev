import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { clearable } from '../utils/clearable';
import {
  CancelReasonSchema, CreatePurchaseInvoiceSchema, RevisePurchaseInvoicePreviewSchema, RevisePurchaseInvoiceSchema, UpdateInvoiceMetaSchema,
} from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { assertDateOrder, sameDay } from '../utils/dateOrder';
import { handleRouteError } from '../utils/errors';
import { cancelPurchaseInvoiceInTx } from '../services/invoiceCancellation';
import { negativeStockBypassDenied, negativeStockForbiddenBody } from '../utils/negativeStockGate';
import { submitPurchaseInvoiceInTx } from '../services/purchaseInvoiceSubmit';
import { revisePurchaseInvoiceInTx } from '../services/purchaseInvoiceRevise';
import { previewPurchaseInvoiceRevision } from '../services/purchaseInvoiceRevisePreview';
import { computePurchaseInvoiceTotals } from '../services/purchaseInvoiceCalc';
import { invoiceTaxSummaryView } from '../services/invoiceTaxSummary';
import { needsApproval, queueApproval, approvalsLink } from '../services/approvalGate';
import { viaAiraNote } from '../services/approvalOrigin';
import { notifyApprovers } from '../services/approvalNotice';
import { queueEditApproval } from '../services/approvalEditRequests';
import { sumMoney } from '../utils/sumMoney';
import { logger } from '../lib/logger';
import { z } from 'zod';
import { matchPurchaseInvoiceLines } from '../services/threeWayMatchLoad';
import { assertLinkedLinesMatch } from '../services/purchaseInvoiceMatch';
import { planPurchaseInvoiceLines } from '../services/purchaseInvoiceLineAccounts';
import { withPurchaseRates } from '../services/purchasing/purchaseLineVat';
import { purchaseInvoiceFixedAssets } from '../services/assets/assetPurchaseInvoice';
import { foldRefundRowsIntoSources, foldRevisionCreditRows, PAYMENT_ALLOCATION_PAYMENT_SELECT, withCashAccountFlags } from '../services/paymentAllocationDetail';
import { systemAccounts } from '../services/systemAccounts';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildPurchaseInvoiceWhere,
  DEFAULT_PURCHASE_INVOICE_SORT,
  PURCHASE_INVOICE_SORT_FIELDS,
  purchaseInvoiceOrderBy,
  purchaseOverdueWhere,
  summarizePurchaseInvoices,
} from '../services/purchaseInvoiceList';
import { sendExcel } from '../services/exports/excelFile';
import { purchaseInvoiceExport } from '../services/exports/listExports';
import { requestLanguage } from '../middleware/responseLanguage';
import { DEFAULT_LANGUAGE } from '../utils/language';

const router = Router();

/** Stand-in reason for a preview asked before the user typed one (it only names the rolled-back journal). */
const PREVIEW_REASON = 'Pratinjau revisi harga';

/** The request as sent, with the rate the server filled in on lines that sent none. */
const payloadWithRates = (raw: { items: object[] }, items: readonly { taxPct?: number }[]) => ({
  ...raw, items: raw.items.map((line, i) => (items[i]?.taxPct === undefined ? line : { ...line, taxPct: items[i].taxPct })),
});

// GET /api/purchase/invoices
// Query: page, limit (≤500), status, partyId, startDate, endDate (YYYY-MM-DD),
// search (invoice number / supplier name), sort (e.g. "-date", "outstanding").
// → { data, total, page, limit }
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    // Max 500 kept for existing callers that still load a whole list.
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 500 });
    const filter = buildPurchaseInvoiceWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, PURCHASE_INVOICE_SORT_FIELDS, DEFAULT_PURCHASE_INVOICE_SORT);

    const [invoices, total] = await Promise.all([
      prisma.purchaseInvoice.findMany({
        where,
        include: {
          supplier: true, items: true,
          returns: { where: { status: { not: 'Cancelled' } }, select: { apReducedAmount: true } },
        },
        orderBy: purchaseInvoiceOrderBy(sort),
        skip,
        take,
      }),
      prisma.purchaseInvoice.count({ where }),
    ]);

    // returnedAmount: settled by returns, not by a payment.
    const rows = invoices.map(({ returns, ...inv }) => ({ ...inv, returnedAmount: sumMoney(returns.map((r) => r.apReducedAmount)) }));
    return res.json({ data: rows, total, page, limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /purchase/invoices error');
    return res.status(500).json({ error: 'Gagal mengambil data invoice pembelian.' });
  }
});

// Excel file of every row matching the filters of the list, built here without a row limit (finding 73).
router.get('/export', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const filter = buildPurchaseInvoiceWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const sort = parseSort(query.sort, PURCHASE_INVOICE_SORT_FIELDS, DEFAULT_PURCHASE_INVOICE_SORT);
    return await sendExcel(res, prisma, purchaseInvoiceExport(filter.where, purchaseInvoiceOrderBy(sort), requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    return handleRouteError(res, error, 'GET /purchase/invoices/export', 'Gagal mengekspor data.');
  }
});

// GET /api/purchase/invoices/summary — KPI totals for the same filters as the
// list (status, partyId, startDate, endDate, search). Declared before /:id.
router.get('/summary', async (req, res) => {
  try {
    const filter = buildPurchaseInvoiceWhere(req.query as Record<string, unknown>);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const [groups, overdue] = await Promise.all([
      prisma.purchaseInvoice.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
        _sum: { grandTotal: true, outstanding: true },
      }),
      prisma.purchaseInvoice.aggregate({
        where: { AND: [where, purchaseOverdueWhere(new Date())] },
        _count: { _all: true },
        _sum: { outstanding: true },
      }),
    ]);
    return res.json(summarizePurchaseInvoices(groups, overdue));
  } catch (error) {
    logger.error({ error }, 'GET /purchase/invoices/summary error');
    return res.status(500).json({ error: 'Gagal menghitung ringkasan invoice pembelian.' });
  }
});

// POST /api/purchase/invoices/match-preview — three-way match (PO ↔ STT ↔
// faktur) for an unsaved payload, counting what other active invoices already billed on each PO
// line. billingMode is passed on: a partial billing below the STT quantity is not a quantity
// difference (E5-R12). On save the hard rules (item and warehouse from the STT, quantity within the
// unbilled remainder) refuse, and the soft ones (price above the PO tolerance, over-billing a PO line) need
// matchOverrideReason or an approval note (services/purchaseInvoiceMatch.ts).
const MatchPreviewSchema = z.object({
  items: z
    .array(
      z.object({
        itemName: z.string().optional().nullable(),
        unit: z.string().optional().nullable(),
        quantity: z.coerce.number().min(0),
        timbanganDiterima: z.coerce.number().min(0).nullable().optional(),
        rate: z.coerce.number(),
        discount: z.coerce.number().min(0).max(100).nullable().optional(),
        taxPct: z.coerce.number().min(0).max(100).nullable().optional(),
        potonganItem: z.coerce.number().min(0).nullable().optional(),
        goodsReceiptItemId: z.string().uuid().nullable().optional(),
        billingMode: z.enum(['partial', 'final']).nullable().optional(),
      }),
    )
    .max(500),
});
router.post('/match-preview', async (req, res) => {
  const body = validateBody(MatchPreviewSchema, req.body, res);
  if (!body) return;
  try {
    return res.json(await matchPurchaseInvoiceLines(prisma, body.items));
  } catch (error) {
    return handleRouteError(res, error, 'POST /purchase/invoices/match-preview', 'Gagal mencocokkan PO–STT–invoice.');
  }
});

// GET /api/purchase/invoices/:id — detail single invoice
router.get('/:id', async (req, res) => {
  try {
    const invoice = await prisma.purchaseInvoice.findUnique({
      where: { id: req.params.id },
      include: {
        supplier: true,
        items: {
          include: {
            // Source STT/BPB per line, so the PI shows which receipt each item came from.
            goodsReceiptItem: {
              select: {
                id: true,
                goodsReceipt: { select: { id: true, sttNumber: true, date: true } },
              },
            },
          },
        },
        user: { select: { id: true, fullName: true } },
        depositApplications: {
          // Sertakan yang dibatalkan juga (read-only) agar riwayat/kronologi
          // pembayaran lengkap terlihat di UI — mis. UM diajukan lalu dibatalkan
          // dan diganti dengan alokasi baru di tanggal lain.
          include: {
            depositPayment: { select: { id: true, paymentNumber: true, date: true, amount: true } },
          },
          orderBy: { appliedAt: 'asc' },
        },
        // Returns, cancelled ones included for the history: apReducedAmount settled part of the invoice
        // without a payment, creditCreatedAmount became a Supplier credit.
        returns: {
          select: { id: true, returnNumber: true, date: true, status: true, apReducedAmount: true, creditCreatedAmount: true },
          orderBy: { returnNumber: 'asc' },
        },
        // Price revision history (E5-R13), cancelled and legacy ones included, oldest first.
        revisions: {
          select: {
            id: true, seq: true, reason: true, totalDelta: true, vatCreditedDelta: true, lines: true, status: true, isLegacy: true, createdAt: true, cancelledAt: true,
            journalEntry: { select: { id: true, entryNumber: true } },
            user: { select: { fullName: true } },
          },
          orderBy: { seq: 'asc' },
        },
        // Landed-cost allocations (E5-R14) per line and target STT line, cancelled ones included, oldest first.
        landedAllocations: {
          select: {
            id: true, purchaseInvoiceItemId: true, basis: true, basisValue: true, amount: true, isCancelled: true, createdAt: true,
            revision: { select: { seq: true } },
            goodsReceiptItem: {
              select: {
                id: true, itemName: true, quantity: true, unit: true,
                goodsReceipt: { select: { id: true, sttNumber: true, date: true, partyId: true, supplier: { select: { id: true, name: true } } } },
              },
            },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });

    // Each payment's net settlement: a refund's negative row is subtracted from its source's row, and
    // a price revision credit is one marked row of its net. Accounts carry isCash (CASH role) so the
    // client tells cash from deductions (E4-R13).
    const allocations = withCashAccountFlags(foldRevisionCreditRows(foldRefundRowsIntoSources(await prisma.paymentAllocation.findMany({
      where: { invoiceType: 'PurchaseInvoice', invoiceId: invoice.id, isCancelled: false },
      include: { payment: { select: PAYMENT_ALLOCATION_PAYMENT_SELECT } },
      orderBy: { payment: { date: 'asc' } },
    }))), await systemAccounts.getCashAccountIds());

    // Additive: three-way match summary. A failure here must not break the detail.
    let match = null;
    try {
      // The invoice's own lines are in the payload already; other invoices on the same PO lines count.
      // A stored line that did not close its STT line is a partial billing (E5-R12).
      const lines = invoice.items.map((it) => ({ ...it, billingMode: it.isFinalBilling ? 'final' as const : 'partial' as const }));
      match = await matchPurchaseInvoiceLines(prisma, lines, { excludeInvoiceId: invoice.id });
    } catch (err) {
      logger.warn({ err, invoiceId: invoice.id }, 'three-way match failed (ignored)');
    }

    // Fixed asset lines and the assets registered from them (E8-R4), for "register as an asset".
    const fixedAssets = await purchaseInvoiceFixedAssets(prisma, invoice);

    const { returns: purchaseReturns, ...detail } = invoice;
    return res.json({ ...detail, taxSummary: invoiceTaxSummaryView('purchase', invoice), purchaseReturns, paymentAllocations: allocations, match, fixedAssets });
  } catch (error) {
    logger.error({ error }, 'GET /purchase/invoices/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail invoice.' });
  }
});

// POST /api/purchase/invoices — create purchase invoice.
// Heavy lifting (landed cost, multi-account JE, stock, WAC, COGS backfill)
// lives in services/purchaseInvoiceSubmit.ts.
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreatePurchaseInvoiceSchema, req.body, res);
  if (!body) return;

  try {
    // Approval gate: roles without approval.bypass are queued; the document is created on approve.
    if (await needsApproval(req.user!.role)) {
      // The hard match rules and the line accounts (E5-R10) run before queueing, so an approver
      // never gets a payload bound to fail.
      const { request, amount } = await prisma.$transaction(async (tx) => {
        assertDateOrder('invoiceDue', body.date, body.dueDate);
        const { lines } = await assertLinkedLinesMatch(tx, body);
        // The rates are filled in now and stored: the approver sees, and approval posts, these amounts.
        const items = await withPurchaseRates(tx, body.date, lines);
        await planPurchaseInvoiceLines(tx, { ...body, items });
        // The payload carries no line amounts, so the queue amount (list, notification, dialog)
        // is the invoice grand total computed with the same helper the posting uses.
        const amount = computePurchaseInvoiceTotals({ ...body, items }).grandTotal.toNumber();
        const request = await queueApproval(tx, {
          documentType: 'PurchaseInvoice',
          payload: payloadWithRates(req.body, items),
          amount,
          requestedBy: req.user!.userId,
          session: req.user,
          label: 'Invoice Pembelian (menunggu approval)',
        });
        return { request, amount };
      });
      const requester = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { fullName: true } });
      const link = approvalsLink(request.id);
      await notifyApprovers(request, {
        title: '🔔 Persetujuan: Invoice Pembelian',
        message: `Invoice Pembelian senilai Rp ${amount.toLocaleString('id-ID')} dari ${requester?.fullName ?? 'staf'}${viaAiraNote(req.user)} menunggu persetujuan Anda.${link ? `\n\n🔗 Buka & proses: ${link}` : ''}`,
      });
      return res.status(202).json({ pendingApproval: true, request, message: 'Invoice menunggu persetujuan manajer sebelum diproses.' });
    }
    const result = await prisma.$transaction(
      (tx) => submitPurchaseInvoiceInTx(tx, body, req.user!.userId),
      { timeout: 15000 },
    );
    return res.status(201).json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /purchase/invoices', 'Gagal menyimpan invoice pembelian.');
  }
});


// PUT /api/purchase/invoices/:id: edit invoice (notes, dueDate, terms)
router.put('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdateInvoiceMetaSchema, req.body, res);
  if (!body) return;
  try {
    const invoice = await prisma.purchaseInvoice.findUnique({ where: { id: req.params.id as string } });
    if (!invoice) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });
    if (invoice.status === 'Cancelled') return res.status(400).json({ error: 'Invoice sudah dibatalkan, tidak bisa diubah.' });

    // A stored wrong order stays editable: only a changed due date is judged.
    if (body.dueDate !== undefined && !sameDay(body.dueDate, invoice.dueDate)) {
      assertDateOrder('invoiceDue', invoice.date, body.dueDate);
    }
    const data: Prisma.PurchaseInvoiceUpdateInput = {};
    if (body.notes !== undefined) data.notes = clearable(body.notes);
    if (body.dueDate !== undefined) data.dueDate = body.dueDate ? new Date(body.dueDate) : null;
    if (body.terms !== undefined) data.terms = clearable(body.terms);

    const updated = await prisma.purchaseInvoice.update({ where: { id: invoice.id }, data });
    return res.json(updated);
  } catch (error: any) {
    return handleRouteError(res, error, 'PUT /purchase/invoices/:id', 'Gagal memperbarui invoice.');
  }
});

// POST /api/purchase/invoices/:id/revise-price — price revision (Supplier correction), recomputed in
// full (services/purchaseInvoiceRevise.ts). Non-bypass roles queue it with the previewed total.
// Goods delta split: stock part → Persediaan (Revaluation), part already gone → 5.11.
router.post('/:id/revise-price', async (req: AuthRequest, res) => {
  const body = validateBody(RevisePurchaseInvoiceSchema, req.body, res);
  if (!body) return;
  try {
    // Approval gate: revisi harga mengubah nilai persediaan/GL → non-bypass hanya mengantrekan.
    if (await needsApproval(req.user!.role)) {
      const q = await queueEditApproval(prisma, { documentType: 'PurchaseInvoiceRevisePrice', targetId: req.params.id as string, body, rawBody: req.body, userId: req.user!.userId, session: req.user });
      return q.ok ? res.status(q.status).json(q.body) : res.status(q.status).json({ error: q.error, ...(q.code ? { code: q.code } : {}) });
    }
    const result = await prisma.$transaction(
      (tx) => revisePurchaseInvoiceInTx(tx, {
        invoiceId: req.params.id as string, lines: body.lines, reason: body.reason, expectedTotalDelta: body.previewTotalDelta ?? null,
        expectedToCredit: body.previewToCredit ?? null,
      }, req.user!.userId),
      { timeout: 30000 },
    );
    logger.info({ invoiceId: req.params.id, userId: req.user!.userId }, 'Purchase invoice price revised via API');
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /purchase/invoices/:id/revise-price', 'Gagal merevisi harga invoice.');
  }
});

// POST /api/purchase/invoices/:id/revise-price/preview — what the revision would post now: the real
// revision run in a rolled-back transaction (previewPurchaseInvoiceRevision, the same function the
// approval queue stores as previewTotalDelta). Writes nothing and never queues; a refusal comes back
// as the revision would raise it. → RevisionSummary (totalDelta, toStock, toVariance, toLineAccounts,
// grandTotal, outstanding, lines).
router.post('/:id/revise-price/preview', async (req: AuthRequest, res) => {
  const body = validateBody(RevisePurchaseInvoicePreviewSchema, req.body, res);
  if (!body) return;
  try {
    const preview = await previewPurchaseInvoiceRevision(prisma, {
      invoiceId: req.params.id as string, lines: body.lines, reason: body.reason?.trim() || PREVIEW_REASON,
    }, req.user!.userId);
    return res.json(preview);
  } catch (error) {
    return handleRouteError(res, error, 'POST /purchase/invoices/:id/revise-price/preview', 'Gagal menghitung pratinjau revisi harga.');
  }
});

// POST /api/purchase/invoices/:id/cancel — cancel purchase invoice
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    // Legacy PI-owned stock may have left the warehouse; taking it out anyway needs the bypass.
    const allowNegativeStock = req.body?.allowNegativeStock === true;
    const negativeStockReason = typeof req.body?.negativeStockReason === 'string' ? req.body.negativeStockReason : null;
    if (allowNegativeStock && (!negativeStockReason || negativeStockReason.trim().length < 10)) {
      return res.status(400).json({ error: 'Alasan stok minus wajib diisi (minimal 10 karakter).' });
    }
    if (await negativeStockBypassDenied(req.user!.role, allowNegativeStock)) {
      return res.status(403).json(negativeStockForbiddenBody());
    }
    const result = await prisma.$transaction(
      (tx) => cancelPurchaseInvoiceInTx(tx, req.params.id as string, cancelTrail(req.user!.userId, body.reason), { allowNegativeStock, negativeStockReason }),
      { timeout: 30000 },
    );
    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /purchase/invoices/:id/cancel', 'Gagal membatalkan invoice.');
  }
});

export default router;
