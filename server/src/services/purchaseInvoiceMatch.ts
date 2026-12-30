/**
 * Hard rules of matching a purchase invoice to its goods receipts (E5-R11, plan §2.3), with no
 * override: a line billed from an STT line takes the STT's item, warehouse and unit (a different
 * value sent is refused, an empty one is filled), and the invoiced quantity, rounded to the 3
 * decimals the invoice line stores, stays within what the STT line has not been billed for yet
 * (R = quantity − qty_invoiced − qty_returned_unbilled, services/purchaseBilling.ts): a line with
 * nothing left is refused PI_RECEIPT_LINE_BILLED, a legacy backfill STT (its goods came in through
 * the old invoice itself) PI_RECEIPT_LEGACY_BACKFILL, and a partial billing with refaksi
 * PI_PARTIAL_REFAKSI. The same check runs when a purchase invoice is posted, queued for approval and
 * resubmitted, so an approver never receives a payload that is bound to fail.
 *
 * Soft rules (plan §2.3): a net unit price above the net PO price + PI_PRICE_TOLERANCE_PCT, or a PO
 * line billed past its ordered quantity by this and the other active invoices together, needs a
 * reason (>= 10 characters) from whoever posts directly, or an approval note of the same length when
 * a queued invoice is approved (owner decision #7). A price below the PO (decision #2) and a PPN % that differs from the PO line are only shown.
 * The posting runs them under the PO line locks (step 1d of the purchase lock order) and keeps the
 * match snapshot with the reason on the invoice.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { effectiveQuantity } from './purchaseInvoiceCalc';
import { matchPurchaseInvoiceLines, type MatchInvoiceLine } from './threeWayMatchLoad';
import type { MatchResult } from './threeWayMatch';
import { assertPartialWithoutRefaksi, assertReceiptLineOpen, unbilledRemainder, type BillingMode } from './purchaseBilling';

type Db = Prisma.TransactionClient;

/** Error code (400): a line from an STT names another item, warehouse or unit than the STT line. */
export const PI_LINE_STT_MISMATCH = 'PI_LINE_STT_MISMATCH';
/** Error code (400): the invoiced quantity of an STT line exceeds its unbilled remainder. */
export const PI_QTY_OVER_RECEIPT = 'PI_QTY_OVER_RECEIPT';
/** Error code (400): an invoice line bills an STT line made by the legacy backfill (no accrual of its own). */
export const PI_RECEIPT_LEGACY_BACKFILL = 'PI_RECEIPT_LEGACY_BACKFILL';
/** Error code (400): a soft-rule variance posted directly without a reason. */
export const PI_MATCH_OVERRIDE_REQUIRED = 'PI_MATCH_OVERRIDE_REQUIRED';
/** Error code (400): a queued invoice with a soft-rule variance approved without an approval note. */
export const PI_MATCH_APPROVAL_NOTE_REQUIRED = 'PI_MATCH_APPROVAL_NOTE_REQUIRED';
/** Minimum length of the override reason and of the approval note that stands in for it. */
export const MATCH_OVERRIDE_REASON_MIN = 10;
/** audit_trail action of an invoice posted past the soft rules. */
export const PI_MATCH_OVERRIDE_AUDIT_ACTION = 'PI_MATCH_OVERRIDE';

/** The invoice-line fields the hard rules read; the create payload and its schema both fit. */
export interface MatchableLine {
  itemName: string;
  inventoryItemId?: string | null;
  warehouseId?: string | null;
  quantity: number;
  unit?: string | null;
  timbanganDiterima?: number | null;
  refaksi?: number | null;
  goodsReceiptItemId?: string | null;
  /** E5-R12: partial or final billing of the STT line; empty = final (owner decision #13). */
  billingMode?: BillingMode | null;
}

/** Scale of purchase_invoice_items.quantity (Decimal(15,3)): the quantity the rules compare is the one stored. */
const PI_QTY_DECIMALS = 3;

/** An STT line as the hard rules need it, with its billing columns (E5-R12). */
export interface ReceiptLineForMatch {
  id: string;
  sttNumber: string;
  itemName: string;
  inventoryItemId: string;
  warehouseId: string;
  warehouseName: string;
  quantity: Decimal;
  unit: string;
  /** Σ receipt_qty_covered of its lines on active invoices. */
  qtyInvoiced: Decimal;
  /** Quantity returned straight from the STT before it was billed (PR-7.12a2). */
  qtyReturnedUnbilled: Decimal;
  /** The STT was made by the backfill of a legacy invoice. */
  isLegacyBackfill: boolean;
}

export interface MatchOutcome<L extends MatchableLine> {
  /** The invoice lines with item, warehouse and unit taken from their STT line (new objects). */
  lines: L[];
}

/**
 * Lines linked to an STT line get its item, warehouse and unit; unlinked lines are returned as they
 * are. A linked line that names another item, warehouse or unit (case and spaces ignored), or an STT
 * line that does not exist, throws PI_LINE_STT_MISMATCH: the quantity rule compares in the STT unit,
 * so a line in another unit (11 ton against 10.000 kg) is not converted. Pure: the input lines are
 * not changed.
 */
export function resolveLinkedLines<L extends MatchableLine>(
  lines: readonly L[],
  receiptLines: ReadonlyMap<string, ReceiptLineForMatch>,
): L[] {
  return lines.map((line) => {
    if (!line.goodsReceiptItemId) return line;
    const stt = receiptLines.get(line.goodsReceiptItemId);
    if (!stt) {
      throw new BusinessError(`Baris STT untuk "${line.itemName}" tidak ditemukan.`, PI_LINE_STT_MISMATCH);
    }
    if (line.inventoryItemId && line.inventoryItemId !== stt.inventoryItemId) {
      throw new BusinessError(
        `Barang baris invoice dari STT ${stt.sttNumber} harus ${stt.itemName}, sesuai STT.`,
        PI_LINE_STT_MISMATCH,
      );
    }
    if (line.warehouseId && line.warehouseId !== stt.warehouseId) {
      throw new BusinessError(
        `Gudang baris invoice dari STT ${stt.sttNumber} harus ${stt.warehouseName}, sesuai STT.`,
        PI_LINE_STT_MISMATCH,
      );
    }
    const unit = line.unit?.trim();
    if (unit && unit.toLowerCase() !== stt.unit.trim().toLowerCase()) {
      throw new BusinessError(
        `Satuan baris invoice dari STT ${stt.sttNumber} harus ${stt.unit}, sesuai STT.`,
        PI_LINE_STT_MISMATCH,
      );
    }
    return { ...line, inventoryItemId: stt.inventoryItemId, warehouseId: stt.warehouseId, unit: stt.unit };
  });
}

/** What an STT line can still be billed for: quantity − qty_invoiced − qty_returned_unbilled. */
export function unbilledQtyOf(
  receiptLine: Pick<ReceiptLineForMatch, 'quantity' | 'qtyInvoiced' | 'qtyReturnedUnbilled'>,
): Decimal {
  return unbilledRemainder(receiptLine);
}

/**
 * Throws PI_RECEIPT_LEGACY_BACKFILL for a legacy backfill STT line, PI_RECEIPT_LINE_BILLED for a line
 * with nothing left, and PI_QTY_OVER_RECEIPT when the invoiced quantity of an STT line (all its lines
 * together) exceeds its remainder.
 */
export function assertWithinUnbilled(
  lines: readonly MatchableLine[],
  receiptLines: ReadonlyMap<string, ReceiptLineForMatch>,
): void {
  const invoiced = new Map<string, Decimal>();
  for (const line of lines) {
    if (!line.goodsReceiptItemId) continue;
    // Rounded like the stored line: 10000.1 - 0.3 from the form is 9999.800000000001, stored 9999.800.
    const qty = effectiveQuantity(line).toDecimalPlaces(PI_QTY_DECIMALS, Decimal.ROUND_HALF_UP);
    invoiced.set(line.goodsReceiptItemId, (invoiced.get(line.goodsReceiptItemId) ?? new Decimal(0)).plus(qty));
  }
  for (const [id, qty] of invoiced) {
    const stt = receiptLines.get(id);
    if (!stt) continue; // resolveLinkedLines already refused it
    if (stt.isLegacyBackfill) {
      throw new BusinessError(
        `STT ${stt.sttNumber} dibuat otomatis dari Invoice lama dan tidak bisa ditagih lagi.`,
        PI_RECEIPT_LEGACY_BACKFILL,
      );
    }
    assertReceiptLineOpen(stt);
    const unbilled = unbilledQtyOf(stt);
    if (qty.gt(unbilled)) {
      throw new BusinessError(
        `Qty invoice ${qty.toString()} untuk ${stt.itemName} dari STT ${stt.sttNumber} melebihi sisa yang belum ditagih (${unbilled.toString()} ${stt.unit}).`,
        PI_QTY_OVER_RECEIPT,
      );
    }
  }
}

/** Loads the STT lines the invoice lines link to, with their billing columns. */
export async function loadReceiptLinesForMatch(db: Db, ids: readonly string[]): Promise<Map<string, ReceiptLineForMatch>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db.goodsReceiptItem.findMany({
    where: { id: { in: unique } },
    select: {
      id: true, itemName: true, inventoryItemId: true, warehouseId: true, quantity: true, unit: true,
      qtyInvoiced: true, qtyReturnedUnbilled: true,
      goodsReceipt: { select: { sttNumber: true, isLegacyBackfill: true } },
      warehouse: { select: { name: true } },
    },
  });
  return new Map(rows.map((r) => [r.id, {
    id: r.id,
    sttNumber: r.goodsReceipt.sttNumber,
    itemName: r.itemName,
    inventoryItemId: r.inventoryItemId,
    warehouseId: r.warehouseId,
    warehouseName: r.warehouse.name,
    quantity: new Decimal(r.quantity.toString()),
    unit: r.unit,
    qtyInvoiced: new Decimal(r.qtyInvoiced.toString()),
    qtyReturnedUnbilled: new Decimal(r.qtyReturnedUnbilled.toString()),
    isLegacyBackfill: r.goodsReceipt.isLegacyBackfill,
  }]));
}

/**
 * The hard rules on an invoice payload: resolves item and warehouse of the STT-linked lines and
 * checks their quantities. Call it after the STT headers are locked when posting; the queue and
 * resubmit routes call it in a read transaction. Throws PI_LINE_STT_MISMATCH / PI_QTY_OVER_RECEIPT /
 * PI_RECEIPT_LINE_BILLED / PI_RECEIPT_LEGACY_BACKFILL / PI_PARTIAL_REFAKSI.
 */
export async function assertLinkedLinesMatch<L extends MatchableLine>(
  db: Db,
  body: { items: readonly L[] },
): Promise<MatchOutcome<L>> {
  assertPartialWithoutRefaksi(body.items);
  const ids = body.items.map((l) => l.goodsReceiptItemId).filter((id): id is string => !!id);
  if (ids.length === 0) return { lines: [...body.items] };
  const receiptLines = await loadReceiptLinesForMatch(db, ids);
  const lines = resolveLinkedLines(body.items, receiptLines);
  assertWithinUnbilled(lines, receiptLines);
  return { lines };
}

/** One line breaking a soft rule. */
export interface SoftVariance {
  kind: 'price' | 'overBilled';
  key: string;
  itemName: string;
  unit: string | null;
  sttNumber: string | null;
  poNumber: string | null;
  invoiceUnitPrice: number;
  poUnitPrice: number | null;
  priceDiffPct: number | null;
  orderedQty: number | null;
  otherBilledQty: number | null;
  overOrderedQty: number | null;
}

/**
 * The soft-rule variances of a match: price above the PO beyond tolerance (the match marks a line
 * "price" both ways; only the upward difference counts) and over-billing of a PO line, once per PO line.
 */
export function softVariancesOf(match: MatchResult): SoftVariance[] {
  const out: SoftVariance[] = [];
  const overBilledPoLines = new Set<string>();
  for (const l of match.lines) {
    const base = {
      key: l.key, itemName: l.itemName, unit: l.unit ?? null, sttNumber: l.sttNumber ?? null, poNumber: l.poNumber ?? null,
      invoiceUnitPrice: l.invoiceUnitPrice, poUnitPrice: l.poUnitPrice, priceDiffPct: l.priceDiffPct,
      orderedQty: l.orderedQty, otherBilledQty: l.otherBilledQty ?? null, overOrderedQty: l.overOrderedQty,
    };
    if ((l.status === 'price' || l.status === 'qty_price') && (l.priceDiff ?? 0) > 0) out.push({ kind: 'price', ...base });
    if (l.poItemId && (l.overOrderedQty ?? 0) > 0 && !overBilledPoLines.has(l.poItemId)) {
      overBilledPoLines.add(l.poItemId);
      out.push({ kind: 'overBilled', ...base });
    }
  }
  return out;
}

/** The approval of a queued invoice, passed by services/approvalDecision.ts. */
export interface MatchApproval {
  requestId: string;
  approverId: string;
  note: string;
}

/** Who accepted the variances and why. */
export interface MatchOverride {
  reason: string;
  by: string;
  via: 'reason' | 'approval';
  requestId: string | null;
}

/**
 * Decides whether an invoice with these variances may be posted: none -> null; an approval -> its
 * note (>= 10 characters) is the reason, whatever the payload carried; otherwise the poster's reason
 * (>= 10 characters). Throws PI_MATCH_APPROVAL_NOTE_REQUIRED / PI_MATCH_OVERRIDE_REQUIRED. Pure.
 */
export function resolveMatchOverride(
  variances: readonly SoftVariance[],
  input: { reason?: string | null; userId: string; approval?: MatchApproval | null },
): MatchOverride | null {
  if (variances.length === 0) return null;
  const price = variances.filter((v) => v.kind === 'price').length;
  const overBilled = variances.length - price;
  if (input.approval) {
    const note = input.approval.note.trim();
    if (note.length < MATCH_OVERRIDE_REASON_MIN) {
      throw new BusinessError(
        `Invoice ini melebihi toleransi PO (${price} baris harga di atas PO, ${overBilled} baris PO tertagih melebihi qty PO). Catatan persetujuan wajib diisi (minimal ${MATCH_OVERRIDE_REASON_MIN} karakter) sebagai alasan.`,
        PI_MATCH_APPROVAL_NOTE_REQUIRED,
      );
    }
    return { reason: note, by: input.approval.approverId, via: 'approval', requestId: input.approval.requestId };
  }
  const reason = input.reason?.trim() ?? '';
  if (reason.length < MATCH_OVERRIDE_REASON_MIN) {
    throw new BusinessError(
      `Invoice ini melebihi toleransi PO (${price} baris harga di atas PO, ${overBilled} baris PO tertagih melebihi qty PO). Isi alasan (minimal ${MATCH_OVERRIDE_REASON_MIN} karakter) untuk tetap menyimpan.`,
      PI_MATCH_OVERRIDE_REQUIRED,
    );
  }
  return { reason, by: input.userId, via: 'reason', requestId: null };
}

/** The match as posted, kept in purchase_invoices.match_status (linked lines only). */
export function matchSnapshot(match: MatchResult, variances: readonly SoftVariance[], override: MatchOverride | null) {
  return {
    status: match.status,
    tolerance: match.tolerance,
    variances,
    override,
    lines: match.lines.filter((l) => l.status !== 'unlinked').map((l) => ({
      key: l.key, itemName: l.itemName, unit: l.unit ?? null, status: l.status,
      sttNumber: l.sttNumber ?? null, poNumber: l.poNumber ?? null,
      invoiceQty: l.invoiceQty, receiptQty: l.receiptQty, orderedQty: l.orderedQty,
      otherBilledQty: l.otherBilledQty ?? null, overOrderedQty: l.overOrderedQty,
      invoiceUnitPrice: l.invoiceUnitPrice, poUnitPrice: l.poUnitPrice, priceDiffPct: l.priceDiffPct,
      invoiceTaxPct: l.invoiceTaxPct ?? null, poTaxPct: l.poTaxPct ?? null, taxDiffPct: l.taxDiffPct,
    })),
  };
}

export type MatchSnapshot = ReturnType<typeof matchSnapshot>;

/**
 * The soft rules on invoice lines: the three-way match (with what other active invoices billed on
 * each PO line) and its variances. Posting calls it after the PO lines are locked, the approval
 * dialog without locks. A line without a PPN rate is posted at 0%, so it is compared as 0% here; only
 * the preview (POST /match-preview) leaves such a line out of the PPN comparison.
 */
export async function assessSoftMatch(
  db: Parameters<typeof matchPurchaseInvoiceLines>[0],
  lines: MatchInvoiceLine[],
): Promise<{ match: MatchResult; variances: SoftVariance[] }> {
  const match = await matchPurchaseInvoiceLines(db, lines.map((line) => ({ ...line, taxPct: line.taxPct ?? 0 })));
  return { match, variances: softVariancesOf(match) };
}

/** One audit_trail row for an invoice posted past the soft rules. */
export async function recordMatchOverride(
  tx: Db,
  input: { invoiceId: string; invoiceNumber: string; snapshot: MatchSnapshot; override: MatchOverride },
): Promise<void> {
  await tx.auditLog.create({
    data: {
      userId: input.override.by,
      action: PI_MATCH_OVERRIDE_AUDIT_ACTION,
      entityType: 'PurchaseInvoice',
      entityId: input.invoiceId,
      newValues: {
        invoiceNumber: input.invoiceNumber,
        reason: input.override.reason,
        via: input.override.via,
        requestId: input.override.requestId,
        variances: input.snapshot.variances,
      } as unknown as Prisma.InputJsonValue,
    },
  });
}

/**
 * The match for the approval dialog of a queued invoice: the soft-rule variances and whether the
 * approval note is required (owner decision #7). null when no line is linked to an STT.
 */
export async function approvalMatchView(
  db: Parameters<typeof matchPurchaseInvoiceLines>[0],
  lines: MatchInvoiceLine[],
): Promise<{ match: MatchResult; variances: SoftVariance[]; noteRequired: boolean; minNoteLength: number } | null> {
  if (!lines.some((l) => l.goodsReceiptItemId)) return null;
  const { match, variances } = await assessSoftMatch(db, lines);
  return { match, variances, noteRequired: variances.length > 0, minNoteLength: MATCH_OVERRIDE_REASON_MIN };
}
