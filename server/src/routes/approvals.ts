import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireCap, AuthRequest } from '../middleware/auth';
import { humanOnlyWhen } from '../middleware/humanOnly';
import { requestLanguage } from '../middleware/responseLanguage';
import { translateFields } from '../i18n/translateFields';
import { inReadersWords } from '../mcp/requestTitle';
import { hasCap } from '../services/permissionService';
import { logger } from '../lib/logger';
import { decideApproval } from '../services/approvalDecision';
import { buildApprovalComparison, isEditDocumentType, findPendingForTarget } from '../services/approvalEditRequests';
import { loadApprovalLookups } from '../services/approvalContextLookups';
import { parseApprovalCheckQuery } from '../utils/approvalCheckQuery';
import { applyResubmit, productionRunResubmitAllowed, productionRunResubmitCostError, resubmitAmount } from '../services/approvalResubmit';
import { PRODUCTION_COST_ADHOC_FORBIDDEN, PRODUCTION_HPP_OVERRIDE_FORBIDDEN } from '../services/production/productionCostContext';
import { negativeStockForbiddenBody } from '../utils/negativeStockGate';
import { purchaseInvoiceTotalsView } from '../services/purchaseInvoiceCalc';
import { salesReturnApprovalView } from '../services/salesReturnApprovalView';
import { requestPartyName, withPartyAndDate } from '../services/approvalRequestParty';
import { withNoteCost } from '../services/approvalNoteCost';
import { CreatePurchaseInvoiceBaseSchema } from '../utils/schemas';
import { APPROVAL_BUSY } from '../services/approvalClaim';
import { STALE_STATUS } from '../utils/cancelClaim';
import { BusinessError, handleRouteError } from '../utils/errors';
import { approvalMatchView } from '../services/purchaseInvoiceMatch';
import { receiptLineBillingView } from '../services/purchaseBilling';
import { APPROVAL_HUMAN_ONLY, APPROVAL_NOT_PERMITTED, APPROVAL_OWN_CONFIRM, APPROVAL_ROLE_REQUIRED, APPROVAL_SELF_DECISION, snapshotRequiredRoleInTx, APPROVAL_SCHEDULE_OWNER, AIRA_RULE_TYPE, ruleDocumentType } from '../services/approvalAuthority';
import { CreateApprovalRuleSchema, UpdateApprovalRuleSchema } from '../utils/approvalRuleSchemas';
import { z } from 'zod';
import { requestOriginInTx, assertSameScheduleMaker } from '../services/approvalOrigin';
import { listApprovalRequests, parseApprovalRequestQuery, readSameRequests } from '../services/approvalRequestList';
import { WITHDRAWN, withdrawOwnRequestInTx } from '../services/approvalWithdraw';
import { mayViewRequestDocument, readRequestDocument, withDocumentFigures } from '../services/approvalRequestDocument';
import { AIRA_GUARDS_UNREADABLE } from '../services/airaSwitches';
import { OUTCOME_UNCERTAIN } from '../mcp/constants';
import { lineComparison } from '../mcp/lineComparison';
import { presentValues } from '../mcp/presentValues';
import { AIRA_REQUEST_HELD, readOriginStates } from '../mcp/originState';
import { AIRA_CONFIRM_EXPIRED, AIRA_CONFIRM_NOT_ALLOWED } from '../mcp/ownConfirm';
import { REQUEST_CONTENT_CHANGED } from '../mcp/requestSummary';
import { AIRA_ALREADY_RECORDED, AIRA_EXECUTION_IN_FLIGHT, AIRA_NEEDS_CHECK, RESOLVE_CHECK_OUTCOMES, resolveNeedsCheck } from '../mcp/needsCheck';
import { AIRA_REQUEST_ALREADY_RAN } from '../mcp/requestFate';

const router = Router();

/** What an edit changes, in the language of the reader. */
const comparisonFor = (req: AuthRequest, request: Parameters<typeof buildApprovalComparison>[0]) =>
  translateFields(buildApprovalComparison(request, requestLanguage(req)), requestLanguage(req), ['title', 'label', 'note', 'amountLabel']);

// Approval rules: managing them is its own capability, approval.manage_rules (E7-R2, owner decision
// #26: Admin only by default, no backfill). Deciding stays approval.decide.

/** Decided on the payment request itself by whoever has the role of the rule: no approval.decide needed there. */
const DECIDED_BY_ROLE = 'PaymentRequest';

/** Why this role cannot decide what the rule covers: nobody could decide such a request. Null when it can. */
async function approverRoleError(requiredRole: string, documentType: string): Promise<string | null> {
  const role = await prisma.role.findUnique({ where: { key: requiredRole }, select: { key: true } });
  if (!role) return `Peran ${requiredRole} tidak ditemukan.`;
  if (documentType === DECIDED_BY_ROLE || (await hasCap(requiredRole, 'approval.decide'))) return null;
  return `Peran ${requiredRole} tidak berhak memutus pengajuan, jadi tidak ada yang bisa memutusnya. Pilih peran dengan hak "Putuskan pengajuan orang lain", atau beri peran itu hak tersebut dulu.`;
}

// GET /rules — list all approval rules
router.get('/rules', requireCap('approval.manage_rules'), async (_req, res) => {
  try {
    const rules = await prisma.approvalRule.findMany({
      orderBy: [{ documentType: 'asc' }, { minAmount: 'asc' }],
    });
    res.json(rules);
  } catch (error) {
    logger.error(error, 'GET /approvals/rules error');
    res.status(500).json({ error: 'Gagal mengambil aturan persetujuan.' });
  }
});

// POST /rules — create approval rule
router.post('/rules', humanOnlyWhen('kendali_oleh_orang'), requireCap('approval.manage_rules'), async (req, res) => {
  try {
    const parsed = CreateApprovalRuleSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Input tidak valid.' });
    const roleError = await approverRoleError(parsed.data.requiredRole, parsed.data.documentType);
    if (roleError) return res.status(400).json({ error: roleError });
    const rule = await prisma.approvalRule.create({ data: parsed.data });
    res.status(201).json(rule);
  } catch (error) {
    logger.error(error, 'POST /approvals/rules error');
    res.status(500).json({ error: 'Gagal membuat aturan persetujuan.' });
  }
});

// PUT /rules/:id — update rule (only the fields sent)
router.put('/rules/:id', humanOnlyWhen('kendali_oleh_orang'), requireCap('approval.manage_rules'), async (req, res) => {
  try {
    const parsed = UpdateApprovalRuleSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Input tidak valid.' });
    const existing = await prisma.approvalRule.findUnique({ where: { id: req.params.id as string }, select: { id: true, requiredRole: true, documentType: true } });
    if (!existing) return res.status(404).json({ error: 'Aturan persetujuan tidak ditemukan.' });
    const { requiredRole = existing.requiredRole, documentType = existing.documentType, isActive } = parsed.data;
    // An older rule with such a role can always be switched off, or get another amount.
    if (parsed.data.requiredRole !== undefined || parsed.data.documentType !== undefined || isActive) {
      const roleError = await approverRoleError(requiredRole, documentType);
      if (roleError) return res.status(400).json({ error: roleError });
    }
    const rule = await prisma.approvalRule.update({ where: { id: existing.id }, data: parsed.data });
    res.json(rule);
  } catch (error) {
    logger.error(error, 'PUT /approvals/rules error');
    res.status(500).json({ error: 'Gagal memperbarui aturan.' });
  }
});

// DELETE /rules/:id
router.delete('/rules/:id', humanOnlyWhen('kendali_oleh_orang'), requireCap('approval.manage_rules'), async (req, res) => {
  try {
    await prisma.approvalRule.delete({ where: { id: req.params.id as string } });
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Gagal menghapus aturan.' });
  }
});

// Approval Requests

// GET /requests: what waits for a person first, then newest first (services/approvalRequestList.ts)
// Query: status, mine=true (own requests only), sejak=YYYY-MM-DD (made or decided since that day), page, limit (<= 100)
// → array of the first 100; with page or limit { data, total, page, limit }
router.get('/requests', async (req: AuthRequest, res) => {
  try {
    // Without approval.view_all, users only see their own requests.
    const ownOnly = !(await hasCap(req.user!.role, 'approval.view_all'));
    const query = parseApprovalRequestQuery(req.query as Record<string, unknown>, { userId: req.user!.userId, ownOnly });
    if (!query.ok) return res.status(400).json({ error: query.error });
    const { where, paging, paged } = query;

    const [found, total] = await Promise.all([listApprovalRequests(prisma, where, paging), paged ? prisma.approvalRequest.count({ where }) : 0]);
    const [requests, stateOf, sameAs] = await Promise.all([withDocumentFigures(prisma, found, req.user!), readOriginStates(found), readSameRequests(prisma, found)]);
    // An answer of AIRA has a size limit that a hundred rows only just fit, so only the screen gets party and date.
    const named = req.user!.via === 'mcp' ? requests : await withNoteCost(prisma, await withPartyAndDate(prisma, requests, req.user!));
    const data = named.map((r) => inReadersWords({ ...r, ...stateOf(r.id), ...sameAs(r.id) }, requestLanguage(req)));
    res.json(paged ? { data, total, page: paging.page, limit: paging.limit } : data);
  } catch (error) {
    logger.error(error, 'GET /approvals/requests error');
    res.status(500).json({ error: 'Gagal mengambil daftar pengajuan.' });
  }
});

// GET /requests/:id: one request (notification deep link). Users without
// approval.view_all only see their own.
router.get('/requests/:id', async (req: AuthRequest, res) => {
  try {
    const request = await prisma.approvalRequest.findUnique({
      where: { id: req.params.id as string },
      include: {
        requester: { select: { fullName: true, role: true } },
        approver: { select: { fullName: true } },
        rejecter: { select: { fullName: true } },
      },
    });
    if (!request) return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
    if (!(await hasCap(req.user!.role, 'approval.view_all')) && request.requestedBy !== req.user!.userId) {
      return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
    }
    const [[figured], stateOf, sameAs] = await Promise.all([withDocumentFigures(prisma, [request], req.user!), readOriginStates([request]), readSameRequests(prisma, [request])]);
    const [shown] = await withNoteCost(prisma, [figured]);
    res.json(inReadersWords({ ...shown, ...stateOf(request.id), ...sameAs(request.id), comparison: comparisonFor(req, request) }, requestLanguage(req)));
  } catch (error) {
    logger.error(error, 'GET /approvals/requests/:id error');
    res.status(500).json({ error: 'Gagal mengambil pengajuan.' });
  }
});

// GET /requests/:id/context — info pendukung dialog approval:
// STT sumber per baris (Invoice Pembelian) + lampiran pengajuan & lampiran STT,
// plus party and item names resolved from the payload ids.
router.get('/requests/:id/context', async (req: AuthRequest, res) => {
  try {
    const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id as string } });
    if (!request) return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
    if (!(await hasCap(req.user!.role, 'approval.view_all')) && request.requestedBy !== req.user!.userId) {
      return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
    }
    const payload: any = request.payload ?? {};
    const griIds: string[] = Array.from(new Set(
      ((payload.items ?? []) as any[]).map((it) => it?.goodsReceiptItemId).filter((x: any) => typeof x === 'string' && x),
    ));
    const gris = griIds.length === 0 ? [] : await prisma.goodsReceiptItem.findMany({
      where: { id: { in: griIds } },
      select: {
        id: true, description: true, quantity: true, unit: true, lockedUnitCost: true, itemName: true,
        qtyInvoiced: true, qtyReturnedUnbilled: true,
        goodsReceipt: { select: { id: true, sttNumber: true, date: true, nomorMobil: true, driverName: true, status: true } },
        // The active invoice lines (an STT line may have several since E5-R12).
        invoiceItems: {
          where: { purchaseInvoice: { status: { not: 'Cancelled' } } },
          select: { purchaseInvoice: { select: { invoiceNumber: true } } },
          orderBy: { purchaseInvoice: { invoiceNumber: 'asc' } },
        },
      },
    });
    const sttLines: Record<string, any> = {};
    const sttMap = new Map<string, any>();
    for (const g of gris) {
      const gr: any = g.goodsReceipt;
      const invoiceNumbers = g.invoiceItems.map((it) => it.purchaseInvoice.invoiceNumber);
      const billing = receiptLineBillingView(g);
      sttLines[g.id] = {
        sttNumber: gr?.sttNumber, goodsReceiptId: gr?.id, description: g.description,
        sttDate: gr?.date, sttStatus: gr?.status,
        quantity: Number(g.quantity), unit: g.unit, lockedUnitCost: Number(g.lockedUnitCost),
        // E5-R12: what other invoices billed and what is left to bill.
        qtyInvoiced: Number(g.qtyInvoiced), qtyReturnedUnbilled: Number(g.qtyReturnedUnbilled),
        unbilledQty: billing.unbilledQty.toNumber(), billingStatus: billing.billingStatus, invoiceNumbers,
        // Nothing left to bill on this STT line: the request would bill it twice. A partial billing
        // by another invoice is no warning; its remainder is in unbilledQty.
        alreadyInvoiced: billing.billingStatus === 'Billed' ? (invoiceNumbers[0] ?? null) : null,
      };
      if (gr && !sttMap.has(gr.id)) sttMap.set(gr.id, gr);
    }
    const sttIds = Array.from(sttMap.keys());
    const attSelect = { id: true, fileName: true, mimeType: true, fileSize: true, referenceType: true, referenceId: true, createdAt: true, user: { select: { fullName: true } } };
    const [requestAtt, sttAtt] = await Promise.all([
      prisma.transactionAttachment.findMany({ where: { referenceType: 'approval_request', referenceId: request.id }, orderBy: { createdAt: 'asc' }, select: attSelect }),
      sttIds.length === 0 ? Promise.resolve([] as any[]) : prisma.transactionAttachment.findMany({ where: { referenceType: 'goods_receipt', referenceId: { in: sttIds } }, orderBy: { createdAt: 'asc' }, select: attSelect }),
    ]);
    const stts = sttIds.map((id) => {
      const gr = sttMap.get(id);
      return { ...gr, attachments: sttAtt.filter((a: any) => a.referenceId === id) };
    }).sort((a, b) => String(a.sttNumber).localeCompare(String(b.sttNumber)));
    // Posisi supplier: hutang berjalan & deposit (uang muka) tersisa.
    let supplier: any = null;
    if (payload.partyId) {
      const [party, openInv] = await Promise.all([
        prisma.party.findUnique({ where: { id: payload.partyId }, select: { id: true, name: true, depositBalance: true } }),
        prisma.purchaseInvoice.aggregate({
          where: { partyId: payload.partyId, status: { in: ['Submitted', 'PartiallyPaid', 'Overdue'] as any }, outstanding: { gt: 0 } },
          _sum: { outstanding: true }, _count: { _all: true },
        }),
      ]);
      if (party) supplier = {
        name: party.name,
        depositBalance: Number(party.depositBalance ?? 0),
        openInvoiceCount: openInv._count._all,
        openOutstanding: Number(openInv._sum.outstanding ?? 0),
      };
    }
    // Riwayat harga beli per item (5 transaksi terakhir, semua supplier) utk pembanding.
    const itemIds: string[] = Array.from(new Set(
      ((payload.items ?? []) as any[]).map((it) => it?.inventoryItemId).filter((x: any) => typeof x === 'string' && x),
    ));
    const priceHistory: Record<string, any[]> = {};
    await Promise.all(itemIds.map(async (iid) => {
      const rows = await prisma.purchaseInvoiceItem.findMany({
        where: { inventoryItemId: iid, purchaseInvoice: { status: { not: 'Cancelled' as any } } },
        orderBy: [{ purchaseInvoice: { date: 'desc' } }],
        take: 5,
        select: { rate: true, quantity: true, purchaseInvoice: { select: { invoiceNumber: true, date: true, partyId: true, supplier: { select: { name: true } } } } },
      });
      priceHistory[iid] = rows.map((r: any) => ({
        rate: Number(r.rate), quantity: Number(r.quantity),
        invoiceNumber: r.purchaseInvoice?.invoiceNumber, date: r.purchaseInvoice?.date,
        supplier: r.purchaseInvoice?.supplier?.name,
        sameSupplier: r.purchaseInvoice?.partyId === payload.partyId,
      }));
    }));
    // Party / item names for the dialog (payload stores ids only).
    const lookups = await loadApprovalLookups(prisma, payload);
    // Invoice totals by the posting formula, so the dialog shows what approve will book. Parsed
    // without the header-potongan rule: an old payload still gets totals plus the mismatch flag.
    // null for other types and for a payload that no longer parses.
    const piParsed = request.documentType === 'PurchaseInvoice' ? CreatePurchaseInvoiceBaseSchema.safeParse(payload) : null;
    const piTotals = piParsed?.success ? purchaseInvoiceTotalsView(piParsed.data) : null;
    // The soft match rules as approving would read them (other active invoices on the same PO lines
    // included): with a variance the approval note is required and becomes the reason (decision #7).
    let piMatch: Awaited<ReturnType<typeof approvalMatchView>> = null;
    if (piParsed?.success) {
      try {
        piMatch = await approvalMatchView(prisma, piParsed.data.items);
      } catch (err) {
        logger.warn({ err, requestId: request.id }, 'approval three-way match failed (ignored)');
      }
    }
    const salesReturn = await salesReturnApprovalView(prisma, request, req.user!);
    const partyName = lookups.party?.name ?? await requestPartyName(prisma, request, req.user!);
    const waitingCall = request.status === 'Pending' && request.documentType.startsWith('ai_tool:') ? payload : null;
    const [present, lines] = await Promise.all([presentValues(waitingCall, req.user!), lineComparison(waitingCall, req.user!)]);
    res.json({
      sttLines, stts, requestAttachments: requestAtt, supplier, priceHistory,
      party: lookups.party, partyName, items: lookups.items, costStandards: lookups.costStandards, accounts: lookups.accounts, piTotals, piMatch, salesReturn, present, lineComparison: lines,
      comparison: comparisonFor(req, request),
    });
  } catch (error) {
    logger.error(error, 'GET /approvals/requests/:id/context error');
    res.status(500).json({ error: 'Gagal mengambil detail pendukung.' });
  }
});

// GET /pending?documentType=&documentId= — apakah ada pengajuan Pending utk dokumen ini
// (utk badge "Menunggu persetujuan" + disable tombol edit/revisi). Murah: 1 query terindeks.
router.get('/pending', async (req, res) => {
  try {
    const { documentType, documentId } = req.query;
    if (!isEditDocumentType(documentType) || typeof documentId !== 'string' || !documentId) {
      return res.status(400).json({ error: 'documentType/documentId tidak valid.' });
    }
    const pending = await findPendingForTarget(prisma, documentType, documentId);
    res.json({ pending: pending ? { id: pending.id, createdAt: pending.createdAt } : null });
  } catch (error) {
    logger.error(error, 'GET /approvals/pending error');
    res.status(500).json({ error: 'Gagal memeriksa pengajuan.' });
  }
});

const CreateRequestSchema = z.object({
  documentType: z.string().min(1), documentId: z.string().nullish(), documentNumber: z.string().nullish(), amount: z.coerce.number().finite().optional(),
});

// POST /requests: approval request for an existing document. Number and amount come from the document
// (services/approvalRequestDocument.ts). Without a document that exists, those sent are kept as before:
// approving such a request has no effect on anything. Requests of AIRA are made by mcp/queue.ts alone, so
// neither ai_tool:* nor the type of their rules is taken here: the agent could make up number and amount.
router.post('/requests', async (req: AuthRequest, res) => {
  try {
    const parsed = CreateRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Parameter documentType dan amount (angka) wajib diisi.' });
    const { documentType, documentId, documentNumber } = parsed.data;
    if (ruleDocumentType(documentType) === AIRA_RULE_TYPE) {
      return res.status(400).json({ error: 'Pengajuan AIRA tidak bisa dibuat lewat sini.', code: 'APPROVAL_TYPE_NOT_ALLOWED' });
    }
    const document = documentId ? await readRequestDocument(prisma, documentType, documentId) : null;
    const amount = document?.amount ?? parsed.data.amount;
    if (amount === undefined) return res.status(400).json({ error: 'Parameter documentType dan amount (angka) wajib diisi.' });

    // Check if approval rule matches
    const rule = await prisma.approvalRule.findFirst({
      where: {
        documentType,
        minAmount: { lte: amount },
        isActive: true,
      },
      orderBy: { minAmount: 'desc' },
    });

    if (!rule) {
      return res.json({ required: false, message: 'Tidak perlu persetujuan.' });
    }

    // Check existing pending request
    const existing = await prisma.approvalRequest.findFirst({
      where: { documentType, documentId, status: 'Pending' },
    });
    if (existing) {
      return res.status(400).json({ error: 'Sudah ada pengajuan yang menunggu persetujuan.' });
    }

    const hidden = !!document && !(await mayViewRequestDocument(prisma, documentType, documentId!, req.user!));
    const request = await prisma.$transaction(async (tx) => tx.approvalRequest.create({
      data: {
        documentType,
        documentId,
        documentNumber: hidden ? null : document?.number ?? documentNumber,
        amount: hidden ? null : amount,
        requestedBy: req.user!.userId,
        requiredRole: await snapshotRequiredRoleInTx(tx, documentType, amount),
        ...(await requestOriginInTx(tx, req.user, req.user!.userId)),
      },
    }));

    res.status(201).json({ required: true, request });
  } catch (error) {
    return handleRouteError(res, error, 'POST /approvals/requests', 'Gagal membuat permintaan persetujuan.');
  }
});

// HTTP status of a failed decision: 409 when another decision got there first (STALE_STATUS),
// still holds the request (APPROVAL_BUSY) or an AIRA execution ended uncertain and the request now
// waits as NeedsCheck (AIRA_NEEDS_CHECK), or a resolve-check meets a run still in flight
// (AIRA_EXECUTION_IN_FLIGHT) or a call known to be recorded (AIRA_ALREADY_RECORDED), or a person asks for a
// revision of an AIRA request that already ran (AIRA_REQUEST_ALREADY_RAN), or an option of the Admin holds an agent's request (AIRA_REQUEST_HELD,
// AIRA_GUARDS_UNREADABLE), or the time for the requester's own press has passed (AIRA_CONFIRM_EXPIRED); 403 when the approver may not decide this request
// (services/approvalAuthority.ts: own request, a schedule of their own, other required role, no approvals right, an agent on a
// request that needs a person, anybody but the requester on one waiting for their press) or lacks a
// right the document needs (an ad-hoc production cost line, PRODUCTION_COST_ADHOC_FORBIDDEN; a manual
// production HPP or typed output price, PRODUCTION_HPP_OVERRIDE_FORBIDDEN); 503 when the COMMIT got no
// answer (OUTCOME_UNCERTAIN: a 4xx would say that nothing happened); every other failure,
// PERIOD_LOCKED included, stays 400.
const FORBIDDEN_DECISION_CODES: ReadonlySet<string> = new Set([
  APPROVAL_NOT_PERMITTED, APPROVAL_SELF_DECISION, APPROVAL_SCHEDULE_OWNER, APPROVAL_ROLE_REQUIRED, APPROVAL_HUMAN_ONLY, APPROVAL_OWN_CONFIRM, AIRA_CONFIRM_NOT_ALLOWED,
  PRODUCTION_COST_ADHOC_FORBIDDEN, PRODUCTION_HPP_OVERRIDE_FORBIDDEN,
]);
const CONFLICT_DECISION_CODES: ReadonlySet<string> = new Set([
  STALE_STATUS, APPROVAL_BUSY, AIRA_NEEDS_CHECK, AIRA_EXECUTION_IN_FLIGHT, AIRA_ALREADY_RECORDED, AIRA_REQUEST_HELD, AIRA_GUARDS_UNREADABLE, AIRA_CONFIRM_EXPIRED,
  REQUEST_CONTENT_CHANGED, AIRA_REQUEST_ALREADY_RAN,
]);
export function decisionStatus(code: string | undefined): 400 | 403 | 409 | 503 {
  if (code === OUTCOME_UNCERTAIN) return 503;
  if (code && FORBIDDEN_DECISION_CODES.has(code)) return 403;
  return code && CONFLICT_DECISION_CODES.has(code) ? 409 : 400;
}

// POST /requests/:id/approve — eksekusi dokumen dari payload, lalu tandai Approved.
// Dokumen baru DIBUAT di sini (gate "approve-before-effect"). Submit asli
// dijalankan dgn requester sbg pembuat dokumen (audit menunjuk si penginput).
router.post('/requests/:id/approve', humanOnlyWhen('putusan_oleh_orang'), requireCap('approval.decide'), async (req: AuthRequest, res) => {
  const result = await decideApproval({
    requestId: req.params.id as string,
    action: 'approve',
    actorUserId: req.user!.userId,
    note: req.body?.notes,
    via: req.user!.via,
  });
  if (!result.ok) return res.status(decisionStatus(result.code)).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
  res.json(result);
});

// POST /requests/:id/reject
router.post('/requests/:id/reject', humanOnlyWhen('putusan_oleh_orang'), requireCap('approval.decide'), async (req: AuthRequest, res) => {
  const result = await decideApproval({
    requestId: req.params.id as string,
    action: 'reject',
    actorUserId: req.user!.userId,
    note: req.body?.notes,
    via: req.user!.via,
  });
  if (!result.ok) return res.status(decisionStatus(result.code)).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
  res.json(result);
});

// POST /requests/:id/request-revision: approver asks the requester to fix the request.
// Status → NeedsRevision (reversible), wajib alasan. Dokumen TIDAK dibuat.
router.post('/requests/:id/request-revision', humanOnlyWhen('putusan_oleh_orang'), requireCap('approval.decide'), async (req: AuthRequest, res) => {
  const result = await decideApproval({
    requestId: req.params.id as string,
    action: 'revise',
    actorUserId: req.user!.userId,
    note: req.body?.notes,
    via: req.user!.via,
  });
  if (!result.ok) return res.status(decisionStatus(result.code)).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
  res.json(result);
});

// POST /requests/:id/confirm: the requester runs their own request that waits for their press (confirm_mode
// 'self', mcp/ownConfirm.ts). A person's session only; no approval.decide, because nobody else is asked.
router.post('/requests/:id/confirm', async (req: AuthRequest, res) => {
  const result = await decideApproval({ requestId: req.params.id as string, action: 'confirm', actorUserId: req.user!.userId, via: req.user!.via });
  if (!result.ok) return res.status(decisionStatus(result.code)).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
  res.json(result);
});

const ResolveCheckSchema = z.object({
  outcome: z.enum(RESOLVE_CHECK_OUTCOMES),
  notes: z.string().max(2000).optional(),
});

// POST /requests/:id/resolve-check: a person answers a NeedsCheck AIRA request (E7-R4).
// sudah_tercatat -> Approved without running the call again; belum_tercatat -> Pending (approve
// again: the approval's Idempotency-Key replays a recorded answer or runs it once).
router.post('/requests/:id/resolve-check', requireCap('approval.decide'), async (req: AuthRequest, res) => {
  const parsed = ResolveCheckSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: 'Pilih "sudah_tercatat" atau "belum_tercatat".' });
  try {
    const result = await resolveNeedsCheck({
      requestId: req.params.id as string,
      outcome: parsed.data.outcome,
      actorUserId: req.user!.userId,
      note: parsed.data.notes,
    });
    if (!result) return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });
    res.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof BusinessError) {
      return res.status(decisionStatus(error.code)).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    logger.error({ err: error, requestId: req.params.id }, 'resolve-check failed');
    res.status(500).json({ error: 'Gagal memproses Perlu Cek.' });
  }
});

const WithdrawSchema = z.object({ notes: z.string().trim().max(500, 'Alasan paling panjang 500 karakter.').nullish() });

// POST /requests/:id/withdraw: the requester takes back a request nobody has approved, of any type.
// Needs no approval.decide: nothing is decided. `alreadyRan` with `message` as after a rejection.
router.post('/requests/:id/withdraw', async (req: AuthRequest, res) => {
  const parsed = WithdrawSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Input tidak valid.' });
  const id = req.params.id as string;
  try {
    const ran = await prisma.$transaction((tx) => withdrawOwnRequestInTx(tx, req.user!, id, parsed.data.notes ?? ''));
    logger.info({ requestId: id, by: req.user!.userId }, 'Approval request withdrawn by its requester');
    res.json({ ok: true, id, status: WITHDRAWN, ...(ran ? { alreadyRan: true, ...ran.closed } : {}) });
  } catch (error) {
    return handleRouteError(res, error, 'POST /approvals/requests/:id/withdraw', 'Gagal menarik pengajuan.');
  }
});

// PUT /requests/:id/resubmit — staff perbaiki payload & ajukan ulang.
// Hanya pemilik pengajuan + status NeedsRevision (E7-R2: approval.view_all no longer lets someone
// else resubmit). Status → Pending (lewat gate lagi). Dokumen TETAP dibuat saat approve, bukan di
// sini. The new amount takes the required role again (approvalAuthority snapshot).
router.put('/requests/:id/resubmit', async (req: AuthRequest, res) => {
  try {
    const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id as string } });
    if (!request) return res.status(404).json({ error: 'Request tidak ditemukan.' });
    if (request.requestedBy !== req.user!.userId) {
      return res.status(403).json({ error: 'Bukan pengajuan Anda.' });
    }
    await assertSameScheduleMaker(prisma, req.user, request.scheduledBy);
    if (request.status !== 'NeedsRevision') {
      return res.status(400).json({ error: 'Hanya pengajuan berstatus Perlu Revisi yang dapat diajukan ulang.' });
    }

    const rawPayload = req.body?.payload;
    if (!rawPayload || typeof rawPayload !== 'object') {
      return res.status(400).json({ error: 'Payload tidak valid.' });
    }

    const priced = await resubmitAmount(prisma, request.documentType, rawPayload);
    if (!priced) return res.status(400).json({ error: 'Tipe dokumen tidak didukung.' });
    if (!priced.ok) return res.status(400).json({ error: priced.error, ...(priced.code ? { code: priced.code } : {}) });
    if (!(await productionRunResubmitAllowed(req.user!.role, request.documentType, rawPayload))) {
      return res.status(403).json(negativeStockForbiddenBody());
    }
    const costError = await productionRunResubmitCostError(prisma, request.documentType, rawPayload, req.user!.userId);
    if (costError) return res.status(costError.status).json({ error: costError.message, code: costError.code });

    const { amount } = priced;
    const requiredRole = await snapshotRequiredRoleInTx(prisma, request.documentType, amount, undefined, priced.rule);
    const updated = await prisma.$transaction(async (tx) =>
      applyResubmit(tx, request.id, priced.payload ?? rawPayload, amount, requiredRole, await requestOriginInTx(tx, req.user, request.requestedBy)));
    logger.info({ requestId: request.id, by: req.user!.userId }, 'Approval resubmitted');
    res.json(updated);
  } catch (error) {
    // Resubmitted or decided by someone else since the status check above, an agent at its pending limit,
    // or a schedule of another person.
    if (error instanceof BusinessError && (error.code === STALE_STATUS || error.status === 409)) {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    logger.error(error, 'PUT /approvals/requests/:id/resubmit error');
    res.status(500).json({ error: 'Gagal mengajukan ulang.' });
  }
});

// GET /check — check if a document needs approval
router.get('/check', async (req, res) => {
  const parsed = parseApprovalCheckQuery(req.query);
  if (!parsed) {
    return res.status(400).json({ error: 'Parameter documentType dan amount (angka) wajib diisi.' });
  }
  const { documentType, amount } = parsed;
  try {
    const rule = await prisma.approvalRule.findFirst({
      where: {
        documentType,
        minAmount: { lte: amount },
        isActive: true,
      },
      orderBy: { minAmount: 'desc' },
    });

    res.json({ required: !!rule, rule });
  } catch {
    res.status(500).json({ error: 'Gagal memeriksa persetujuan.' });
  }
});

export default router;
