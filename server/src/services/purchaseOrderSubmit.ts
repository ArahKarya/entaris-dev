import { Prisma, type VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { logger } from '../lib/logger';
import { checkPurchaseOrderClosable, checkPurchaseOrderEditable } from './purchaseOrderRules';
import { purchaseInvoicesOfPoWhere } from './purchaseInvoiceLinks';
import { assertNotConsigned } from './inventory/consignmentGuard';
import { assertStockUnits } from './inventory/stockUnit';
import { assertTreatmentChosen, loadPurchaseVatContext, purchaseLineVat, withPurchaseRates, type PurchaseVatContext } from './purchasing/purchaseLineVat';
import { lockPurchaseOrder } from './purchasing/purchaseOrderLocks';
import { recordRequestEvent } from './aira/eventOutbox';
import { snapshotRequiredRoleInTx } from './approvalAuthority';
import { WITHDRAW_AUDIT_ACTION } from './approvalClaim';
import { requestOriginInTx, type RequestSession } from './approvalOrigin';
import {
  checkPurchaseOrderCancellable,
  checkPurchaseOrderDeletable,
  checkPurchaseOrderEditableLifecycle,
  checkPurchaseOrderSubmittable,
  checkSubmittedEditTotal,
  isPendingApproval,
  matchesApprovalRule,
  PO_APPROVAL_REJECTED,
  resolveSubmitOutcome,
} from './purchaseOrderLifecycle';
import {
  computePurchaseOrderTotals,
  type PurchaseOrderLineTotals,
  type PurchaseOrderTotals,
} from './purchaseOrderCalc';

type Tx = Prisma.TransactionClient;

export interface SubmitPurchaseOrderInput {
  date: string;
  partyId?: string | null; // null = PO Umum
  expectedDeliveryDate?: string | null;
  notes?: string | null;
  terms?: string | null;
  paymentTermDays?: number | null;
  warehouseId?: string | null;
  supplierQuoteRef?: string | null;
  otherCosts?: number;
  otherCostsLabel?: string | null;
  /** 'draft' = Simpan Draf; 'submit' (default, legacy behaviour) = langsung ajukan. */
  saveAs?: 'draft' | 'submit';
  items: Array<{
    inventoryItemId?: string | null;
    itemName: string;
    quantity: number;
    unit: string;
    estimatedRate?: number;
    discount?: number;
    taxPct?: number;
    /** Rule 2: what will happen to the line's PPN; needed to submit a PO with PPN at a PKP company. */
    vatTreatment?: VatTreatment | null;
    description?: string | null;
  }>;
}

type PoItemInput = SubmitPurchaseOrderInput['items'][number];

// PO Khusus → validate supplier exists & is an active supplier party
async function assertSupplier(tx: Tx, partyId: string | null | undefined) {
  if (!partyId) return;
  const party = await tx.party.findUnique({ where: { id: partyId } });
  if (!party) throw new BusinessError('Supplier tidak ditemukan.');
  if (!party.isActive) throw new BusinessError(`Supplier '${party.name}' tidak aktif.`);
  if (party.partyType !== 'Supplier' && party.partyType !== 'Both') {
    throw new BusinessError(`Party '${party.name}' bukan supplier.`);
  }
}

async function assertWarehouse(tx: Tx, warehouseId: string | null | undefined) {
  if (!warehouseId) return;
  const wh = await tx.warehouse.findUnique({ where: { id: warehouseId } });
  if (!wh) throw new BusinessError('Gudang tujuan tidak ditemukan.');
  if (!wh.isActive) throw new BusinessError(`Gudang '${wh.name}' tidak aktif.`);
}

/** The treatment a line keeps. A PKP draft may still leave it open; submitting it does not (assertOrderTreatments). */
function lineTreatment(item: PoItemInput, taxAmount: Decimal, vat: PurchaseVatContext) {
  if (vat.regime === 'PKP' && !item.vatTreatment) return { vatTreatment: null, vatSharePct: null };
  const { treatment, sharePct } = purchaseLineVat(item, taxAmount, vat);
  return { vatTreatment: treatment, vatSharePct: sharePct?.toString() ?? null };
}

function toItemRows(items: PoItemInput[], lines: PurchaseOrderLineTotals[], vat: PurchaseVatContext) {
  return items.map((it, i) => ({
    inventoryItemId: it.inventoryItemId ?? null,
    itemName: it.itemName,
    quantity: it.quantity,
    unit: it.unit,
    estimatedRate: it.estimatedRate ?? 0,
    discount: it.discount ?? 0,
    taxPct: it.taxPct ?? 0,
    ...lineTreatment(it, lines[i].taxAmount, vat),
    taxAmount: lines[i].taxAmount.toNumber(),
    estimatedAmount: lines[i].amount.toNumber(),
    description: it.description ?? null,
  }));
}

interface OrderedLine {
  itemName: string;
  taxAmount: { toString(): string };
  vatTreatment?: VatTreatment | null;
}

/** A PO that goes to the Supplier says what happens to its PPN: the receipts take their price from it. */
function assertOrderTreatments(lines: readonly OrderedLine[], { regime }: PurchaseVatContext): void {
  if (regime !== 'PKP') return;
  lines.filter((l) => !new Decimal(l.taxAmount.toString()).isZero()).forEach(assertTreatmentChosen);
}

/** At a Non PKP company the PPN is part of the cost, also on a line saved before the VAT status was filled in. */
async function storeNonPkpTreatmentInTx(tx: Tx, poId: string, { regime }: PurchaseVatContext): Promise<void> {
  if (regime !== 'NON_PKP') return;
  await tx.purchaseOrderItem.updateMany({
    where: { purchaseOrderId: poId, vatTreatment: null, taxAmount: { not: 0 } }, data: { vatTreatment: 'NON_CREDITABLE' },
  });
}

/** Header columns shared by create & update (pricing + terms + destination). */
function headerData(body: SubmitPurchaseOrderInput, totals: PurchaseOrderTotals) {
  return {
    partyId: body.partyId ?? null,
    notes: body.notes ?? null,
    terms: body.terms ?? null,
    expectedDeliveryDate: body.expectedDeliveryDate ? new Date(body.expectedDeliveryDate) : null,
    paymentTermDays: body.paymentTermDays ?? null,
    warehouseId: body.warehouseId ?? null,
    supplierQuoteRef: body.supplierQuoteRef?.trim() || null,
    otherCostsLabel: body.otherCostsLabel?.trim() || null,
    subtotal: totals.subtotal.toNumber(),
    discountTotal: totals.discountTotal.toNumber(),
    taxTotal: totals.taxTotal.toNumber(),
    otherCosts: totals.otherCosts.toNumber(),
    grandTotal: totals.grandTotal.toNumber(),
    // Backward compat: legacy readers use totalEstimated as the PO value.
    totalEstimated: totals.grandTotal.toNumber(),
  };
}

/**
 * Create a Purchase Order (planning only — no GL / stock impact).
 * Always persisted as Draft first; unless `saveAs === 'draft'` it is then
 * submitted right away (see submitPurchaseOrderDraftInTx). Nomor PO diberikan
 * saat dibuat (juga untuk draf) — lihat purchaseOrderLifecycle.ts.
 *
 * PO bisa Umum (partyId null) atau Khusus (partyId set). STT/PI yang
 * referensikan PO ini akan validate match supplier kalau PO Khusus.
 */
export async function submitPurchaseOrderInTx(
  tx: Tx,
  body: SubmitPurchaseOrderInput,
  userId: string,
  session?: RequestSession,
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');

  // A PO has no GL or stock effect: the year only numbers it, so the period lock does not apply.
  const fiscalYear = await getOpenFiscalYear(tx, parsedDate, { ignoreLock: true });

  await assertSupplier(tx, body.partyId);
  await assertWarehouse(tx, body.warehouseId);
  await assertStockUnits(tx, body.items);
  await assertNotConsigned(tx, body.items.map((it) => it.inventoryItemId), 'Purchase Order');
  const items = await withPurchaseRates(tx, body.date, body.items);
  const vat = await loadPurchaseVatContext(tx, body.date);

  const poNumber = await generateDocumentNumber(tx, 'PO', parsedDate, fiscalYear.id);
  const totals = computePurchaseOrderTotals(items, body.otherCosts ?? 0);

  const po = await tx.purchaseOrder.create({
    data: {
      ...headerData(body, totals),
      poNumber,
      date: parsedDate,
      status: 'Draft',
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      items: { create: toItemRows(items, totals.lines, vat) },
    },
  });

  logger.info(
    { poId: po.id, poNumber, partyId: body.partyId ?? null, grandTotal: totals.grandTotal.toNumber(), lines: body.items.length },
    'Purchase order created (draft)',
  );

  if (body.saveAs === 'draft') return { ...po, approvalRequestId: null };
  const { po: submitted, approvalRequest } = await submitPurchaseOrderDraftInTx(tx, po.id, userId, session);
  return { ...submitted, approvalRequestId: approvalRequest?.id ?? null };
}

const WAITING_FOR = (poId: string) => ({ documentType: 'PurchaseOrder', documentId: poId, status: 'Pending' });

/**
 * Closes what already waits for a PO that is still a plain Draft (POST /approvals/requests takes any PO).
 * Made for the PO as it was then, it could otherwise approve what is submitted now with an older amount
 * and required role. Before the PO row is locked: decisions and withdrawals take the request first too.
 */
async function closeEarlierRequestsInTx(tx: Tx, poId: string, userId: string, session?: RequestSession) {
  const waiting = await tx.approvalRequest.findMany({ where: WAITING_FOR(poId), select: { id: true, documentNumber: true }, orderBy: { id: 'asc' } });
  for (const { id, documentNumber } of waiting) {
    const note = 'Ditutup karena PO-nya diajukan dengan isi terakhir.';
    const { count } = await tx.approvalRequest.updateMany({ where: { id, status: 'Pending' }, data: { status: 'Withdrawn', notes: note, decidedAt: new Date() } });
    if (count === 0) continue; // decided meanwhile
    await recordRequestEvent(tx, id, 'permintaan.diganti');
    await tx.auditLog.create({
      data: {
        userId, action: WITHDRAW_AUDIT_ACTION, entityType: 'approvals', entityId: id, via: session?.via ?? null,
        oldValues: { status: 'Pending' }, newValues: { status: 'Withdrawn', note, documentType: 'PurchaseOrder', documentNumber },
      },
    });
  }
}

async function readSubmittable(tx: Tx, poId: string) {
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId } });
  if (!po) throw new BusinessError('PO tidak ditemukan.');
  const check = checkPurchaseOrderSubmittable(po);
  if (!check.ok) throw new BusinessError(check.error);
  return po;
}

/**
 * "Ajukan" a Draft PO. Active ApprovalRule for 'PurchaseOrder' with
 * minAmount ≤ grandTotal → stays Draft with approvalStatus Pending and an
 * ApprovalRequest (documentId = PO id, payload null) is queued; otherwise the
 * PO becomes Submitted ("Dipesan") immediately. Rule-based for every role
 * (Admin included) — the rule itself is the policy. A PO never has two requests waiting.
 */
export async function submitPurchaseOrderDraftInTx(tx: Tx, poId: string, userId: string, session?: RequestSession) {
  await readSubmittable(tx, poId);
  await closeEarlierRequestsInTx(tx, poId, userId, session);
  await lockPurchaseOrder(tx, poId);
  const po = await readSubmittable(tx, poId);
  const lines = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: poId } });
  await assertStockUnits(tx, lines);
  await assertNotConsigned(tx, lines.map((l) => l.inventoryItemId), 'Purchase Order');
  const vat = await loadPurchaseVatContext(tx, po.date);
  assertOrderTreatments(lines, vat);
  await storeNonPkpTreatmentInTx(tx, poId, vat);

  const grandTotal = Number(po.grandTotal) || Number(po.totalEstimated);
  const rules = await tx.approvalRule.findMany({
    where: { documentType: 'PurchaseOrder', isActive: true },
    select: { minAmount: true, isActive: true },
  });
  const outcome = resolveSubmitOutcome(matchesApprovalRule(rules, grandTotal));

  if (outcome.status === 'Submitted') {
    const updated = await tx.purchaseOrder.update({
      where: { id: poId },
      data: { status: 'Submitted', submittedAt: new Date(), approvalStatus: null },
    });
    logger.info({ poId, poNumber: po.poNumber }, 'Purchase order submitted (no approval rule)');
    return { po: updated, approvalRequest: null };
  }

  const request = await tx.approvalRequest.create({
    data: {
      documentType: 'PurchaseOrder',
      documentId: po.id,
      documentNumber: po.poNumber,
      amount: grandTotal,
      payload: Prisma.DbNull,
      requestedBy: userId,
      requiredRole: await snapshotRequiredRoleInTx(tx, 'PurchaseOrder', grandTotal),
      status: 'Pending',
      ...(await requestOriginInTx(tx, session, userId)),
    },
  });
  const updated = await tx.purchaseOrder.update({
    where: { id: poId },
    data: { approvalStatus: outcome.approvalStatus, approvalNote: null },
  });
  logger.info({ poId, poNumber: po.poNumber, requestId: request.id }, 'Purchase order queued for approval');
  return { po: updated, approvalRequest: request };
}

/** Approval decided (from approvalDecision): approve → Submitted, else back to Draft. */
export async function applyPurchaseOrderApprovalDecisionInTx(
  tx: Tx,
  poId: string,
  decision: 'approve' | 'reject' | 'revise',
  note?: string,
) {
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId } });
  if (!po) throw new BusinessError('PO tidak ditemukan.');
  // Idempotent for reject/revise (retry after a partial failure).
  if (decision !== 'approve' && po.status === 'Draft' && po.approvalStatus === PO_APPROVAL_REJECTED) return po;
  if (!isPendingApproval(po)) throw new BusinessError('PO tidak sedang menunggu persetujuan.');
  if (decision === 'approve') {
    await storeNonPkpTreatmentInTx(tx, poId, await loadPurchaseVatContext(tx, po.date));
    return tx.purchaseOrder.update({
      where: { id: poId },
      data: { status: 'Submitted', submittedAt: new Date(), approvalStatus: null, approvalNote: note || null },
    });
  }
  return tx.purchaseOrder.update({
    where: { id: poId },
    data: { approvalStatus: PO_APPROVAL_REJECTED, approvalNote: note || null },
  });
}

/**
 * A request for this PO was closed by its requester: the PO is a Draft like before it was submitted.
 * Not while another request still waits for it, or when the PO never waited.
 */
export async function giveBackPurchaseOrderInTx(tx: Tx, poId: string): Promise<void> {
  await lockPurchaseOrder(tx, poId);
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId } });
  if (!po || !isPendingApproval(po)) return;
  if (await tx.approvalRequest.count({ where: WAITING_FOR(poId) })) return;
  await tx.purchaseOrder.update({ where: { id: poId }, data: { approvalStatus: null, approvalNote: null } });
}

/** Hapus draf (PO tanpa GL; nomor yang terlewat tidak dipakai ulang). */
export async function deletePurchaseOrderDraftInTx(tx: Tx, poId: string) {
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId } });
  if (!po) throw new BusinessError('PO tidak ditemukan.');
  const check = checkPurchaseOrderDeletable(po);
  if (!check.ok) throw new BusinessError(check.error);
  await tx.purchaseOrder.delete({ where: { id: poId } });
  logger.info({ poId, poNumber: po.poNumber }, 'Purchase order draft deleted');
  return { id: poId, poNumber: po.poNumber };
}

/**
 * Cancel a PO. Tidak menyentuh STT yang sudah terbentuk (STT independen).
 * Tidak ada GL/stock impact untuk dibatalkan. Draf tidak dibatalkan (hapus).
 */
export async function cancelPurchaseOrderInTx(tx: Tx, poId: string) {
  // Header lock first (lock order §1d): an STT submit of this PO holds it, so the cancel waits for it.
  await lockPurchaseOrder(tx, poId);
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId } });
  if (!po) throw new BusinessError('PO tidak ditemukan.');
  const cancellable = checkPurchaseOrderCancellable(po);
  if (!cancellable.ok) throw new BusinessError(cancellable.error);

  // Soft constraint: warn if there are linked STTs but don't block. STT
  // tetap valid (barang sudah diterima). User decision: PO Cancel = OK.
  const linkedSTTCount = await tx.goodsReceipt.count({
    where: { purchaseOrderId: poId, status: { not: 'Cancelled' } },
  });

  const updated = await tx.purchaseOrder.update({
    where: { id: poId },
    data: { status: 'Cancelled', cancelledAt: new Date(), updatedAt: new Date() },
  });

  logger.info(
    { poId, poNumber: po.poNumber, linkedSTTCount },
    'Purchase order cancelled (STTs tetap valid)',
  );
  return updated;
}

/**
 * Edit a PO. Draf (bukan menunggu persetujuan) selalu bisa; PO Dipesan hanya
 * selama terbuka (tidak batal / ditutup) dan belum ada STT maupun PI yang
 * mereferensikannya. Nomor PO & status tetap; item diganti seluruhnya dan
 * total dihitung ulang. Tanpa GL/stok.
 */
export async function updatePurchaseOrderInTx(tx: Tx, poId: string, body: SubmitPurchaseOrderInput) {
  // Header lock first: an STT submitted meanwhile is counted below, so lines it received are never replaced.
  await lockPurchaseOrder(tx, poId);
  const po = await tx.purchaseOrder.findUnique({
    where: { id: poId },
    include: { items: { select: { qtyReceived: true } } },
  });
  if (!po) throw new BusinessError('PO tidak ditemukan.');

  const lifecycle = checkPurchaseOrderEditableLifecycle(po);
  if (!lifecycle.ok) throw new BusinessError(lifecycle.error);
  const [linkedReceiptCount, linkedInvoiceCount] = await Promise.all([
    tx.goodsReceipt.count({ where: { purchaseOrderId: poId, status: { not: 'Cancelled' } } }),
    // Direct header link or via any STT of this PO.
    tx.purchaseInvoice.count({ where: purchaseInvoicesOfPoWhere(poId) }),
  ]);
  const check = checkPurchaseOrderEditable({ ...po, linkedReceiptCount, linkedInvoiceCount });
  if (!check.ok) throw new BusinessError(check.error);

  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  // A PO has no GL or stock effect: the year only numbers it, so the period lock does not apply.
  const fiscalYear = await getOpenFiscalYear(tx, parsedDate, { ignoreLock: true });
  await assertSupplier(tx, body.partyId);
  await assertWarehouse(tx, body.warehouseId);
  await assertStockUnits(tx, body.items);
  await assertNotConsigned(tx, body.items.map((it) => it.inventoryItemId), 'Purchase Order');

  const items = await withPurchaseRates(tx, body.date, body.items);
  const vat = await loadPurchaseVatContext(tx, body.date);
  const totals = computePurchaseOrderTotals(items, body.otherCosts ?? 0);
  if (po.status === 'Submitted') {
    assertOrderTreatments(items.map((it, i) => ({ ...it, taxAmount: totals.lines[i].taxAmount })), vat);
    const rules = await tx.approvalRule.findMany({
      where: { documentType: 'PurchaseOrder', isActive: true },
      select: { minAmount: true, isActive: true },
    });
    const totalCheck = checkSubmittedEditTotal({
      status: po.status,
      previousGrandTotal: Number(po.grandTotal) || Number(po.totalEstimated),
      newGrandTotal: totals.grandTotal.toNumber(),
      rules,
    });
    if (!totalCheck.ok) throw new BusinessError(totalCheck.error);
  }
  await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: poId } });
  const updated = await tx.purchaseOrder.update({
    where: { id: poId },
    data: {
      ...headerData(body, totals),
      date: parsedDate,
      fiscalYearId: fiscalYear.id,
      items: { create: toItemRows(items, totals.lines, vat) },
    },
  });

  logger.info(
    { poId, poNumber: po.poNumber, grandTotal: totals.grandTotal.toNumber(), lines: body.items.length },
    'Purchase order updated',
  );
  return updated;
}

/**
 * Short-close a PO ("Tutup PO"): sisa qty tidak lagi diharapkan. Status tetap
 * Submitted (STT yang sudah ada tetap valid), closedAt + closeReason di-set,
 * dan PO tidak lagi muncul di pemilih PO pada STT. Tanpa GL/stok.
 */
export async function closePurchaseOrderInTx(tx: Tx, poId: string, reason: string) {
  // Header lock first: the quantities read below include an STT submitted meanwhile.
  await lockPurchaseOrder(tx, poId);
  const po = await tx.purchaseOrder.findUnique({
    where: { id: poId },
    include: { items: { select: { quantity: true, qtyReceived: true } } },
  });
  if (!po) throw new BusinessError('PO tidak ditemukan.');
  if (po.status !== 'Submitted') throw new BusinessError('Hanya PO yang sudah dipesan yang bisa ditutup.');
  const check = checkPurchaseOrderClosable(po, reason);
  if (!check.ok) throw new BusinessError(check.error);

  const updated = await tx.purchaseOrder.update({
    where: { id: poId },
    data: { closedAt: new Date(), closeReason: reason.trim() },
  });
  logger.info({ poId, poNumber: po.poNumber }, 'Purchase order short-closed');
  return updated;
}
