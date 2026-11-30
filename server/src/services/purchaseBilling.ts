/**
 * Partial billing of an STT line (E5-R12, plan step 7 §2.4): pure rules, no database. An STT line
 * of quantity Q at locked unit cost c accrued A = round(Q x c, 2) on ACCRUED_PAYABLE (2.2.3). Its
 * physical remainder not billed yet is R = Q − qty_invoiced − qty_returned_unbilled (quantity
 * returned straight from the STT, before it was billed; a return from an invoice does not count).
 *
 * - partial: the invoice line covers the quantity it bills (<= R) and reverses round(covered x c, 2)
 *   of the accrual. When it covers all of R the line closes and is reversed like a final billing.
 * - final (refaksi included; an empty mode, as old payloads, queued approvals and older AIRA tools
 *   send, is final, owner decision #13): it covers R and reverses what is left of A after the other
 *   active invoice lines and the STT returns, so 2.2.3 of the line ends at 0 without a cent left.
 *   Only a final billing may bill less than it covers.
 *
 * The quantity check against R is the hard match rule (assertWithinUnbilled in
 * purchaseInvoiceMatch.ts, called first); here a quantity past it is a programming error. The
 * migration 20261130500000_purchase_partial_billing applies the same status rule in SQL.
 */
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';

/** Error code (400): the STT line has nothing left to bill. */
export const PI_RECEIPT_LINE_BILLED = 'PI_RECEIPT_LINE_BILLED';

/** Error code (400): a partial billing line carries refaksi (only a final billing may, decision #13). */
export const PI_PARTIAL_REFAKSI = 'PI_PARTIAL_REFAKSI';

/** Error code (400): one invoice links the same STT line on more than one of its lines. */
export const PI_DUPLICATE_RECEIPT_LINE = 'PI_DUPLICATE_RECEIPT_LINE';
export const PI_DUPLICATE_RECEIPT_LINE_MESSAGE = 'Satu baris STT hanya boleh ditagih oleh satu baris Invoice.';

/** Schema message: an STT-linked line whose quantity rounds to 0.000 (stored to 3 decimals). */
export const PI_RECEIPT_QTY_TOO_SMALL_MESSAGE = 'Qty baris yang bertaut STT minimal 0,001.';

export type BillingMode = 'partial' | 'final';
export type ReceiptBillingStatus = 'Unbilled' | 'Partial' | 'Billed';

const QTY_DP = 3;
const MONEY_DP = 2;

/** The quantities of an STT line that decide what it can still be billed for. */
export interface ReceiptLineQuantities {
  quantity: Decimal;
  qtyInvoiced: Decimal;
  qtyReturnedUnbilled: Decimal;
}

export interface ReceiptBillingInput extends ReceiptLineQuantities {
  /** c: the cost the STT accrued at. */
  lockedUnitCost: Decimal;
  /** Σ accrual_reversed of the line's other active invoice lines. */
  accrualReversedOthers: Decimal;
  /** Accrual an STT return took back (accrual_returned). */
  accrualReturned: Decimal;
  /** Quantity on the invoice line (timbanganDiterima when given), above 0. */
  billedQty: Decimal;
  /** Empty means final (decision #13). */
  mode?: BillingMode | null;
}

export interface ReceiptBillingPlan {
  /** receipt_qty_covered: the physical quantity the invoice line closes. */
  covered: Decimal;
  /** accrual_reversed: the 2.2.3 amount the invoice line reverses. */
  accrualReversed: Decimal;
  /** is_final_billing: no remainder is left after this line. */
  closes: boolean;
}

/** A = round(Q x c, 2): what the STT line accrued. */
export function receiptLineAccrual(quantity: Decimal, lockedUnitCost: Decimal): Decimal {
  return quantity.times(lockedUnitCost).toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);
}

/** R = Q − qty_invoiced − qty_returned_unbilled. */
export function unbilledRemainder(line: ReceiptLineQuantities): Decimal {
  return line.quantity.minus(line.qtyInvoiced).minus(line.qtyReturnedUnbilled);
}

/**
 * Status of one STT line: Billed when nothing remains to bill, invoiced or not (a line fully
 * returned from the STT is closed too, so it never stays billable), Unbilled while nothing is
 * invoiced, Partial otherwise.
 */
export function receiptLineBillingStatus(line: ReceiptLineQuantities): ReceiptBillingStatus {
  if (unbilledRemainder(line).lte(0)) return 'Billed';
  return line.qtyInvoiced.lte(0) ? 'Unbilled' : 'Partial';
}

/**
 * Status of an STT from its lines: Billed when no line has a remainder (invoiced or returned from
 * the STT), Unbilled when no line is invoiced, Partial otherwise.
 */
export function receiptBillingStatus(lines: readonly ReceiptLineQuantities[]): ReceiptBillingStatus {
  if (lines.every((l) => unbilledRemainder(l).lte(0))) return 'Billed';
  return lines.every((l) => l.qtyInvoiced.lte(0)) ? 'Unbilled' : 'Partial';
}

type DecimalLike = Decimal.Value | { toString(): string };

/** What the read paths show of an STT line (E5-R12): its remainder and status. */
export interface ReceiptLineBillingView {
  /** R, never below 0. */
  unbilledQty: Decimal;
  billingStatus: ReceiptBillingStatus;
}

/** The remainder and status of a stored STT line (Prisma decimals or numbers). */
export function receiptLineBillingView(line: {
  quantity: DecimalLike;
  qtyInvoiced: DecimalLike;
  qtyReturnedUnbilled: DecimalLike;
}): ReceiptLineBillingView {
  const quantities: ReceiptLineQuantities = {
    quantity: new Decimal(line.quantity.toString()),
    qtyInvoiced: new Decimal(line.qtyInvoiced.toString()),
    qtyReturnedUnbilled: new Decimal(line.qtyReturnedUnbilled.toString()),
  };
  return {
    unbilledQty: Decimal.max(unbilledRemainder(quantities), 0),
    billingStatus: receiptLineBillingStatus(quantities),
  };
}

/**
 * The STT line ids that more than one line of one invoice links. planReceiptBilling plans one
 * invoice line per STT line: a second line on the same STT line would reverse its accrual again
 * (the unique constraint on purchase_invoice_items.goods_receipt_item_id refused it until 7.9a).
 */
export function repeatedReceiptLineIds(items: readonly { goodsReceiptItemId?: string | null }[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { goodsReceiptItemId: id } of items) {
    if (!id) continue;
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return [...repeated];
}

/**
 * True when a line linked to an STT line bills a quantity (timbanganDiterima when given, as
 * effectiveQuantity) that is stored as 0.000: it would cover nothing, so the schema refuses it.
 */
export function receiptLineQtyRoundsToZero(item: {
  goodsReceiptItemId?: string | null;
  quantity: number;
  timbanganDiterima?: number | null;
}): boolean {
  if (!item.goodsReceiptItemId) return false;
  const qty = item.timbanganDiterima != null && item.timbanganDiterima > 0 ? item.timbanganDiterima : item.quantity;
  return new Decimal(qty).toDecimalPlaces(QTY_DP, Decimal.ROUND_HALF_UP).lte(0);
}

/** Throws PI_DUPLICATE_RECEIPT_LINE when one invoice links an STT line on more than one line. */
export function assertNoRepeatedReceiptLine(items: readonly { goodsReceiptItemId?: string | null }[]): void {
  if (repeatedReceiptLineIds(items).length > 0) {
    throw new BusinessError(PI_DUPLICATE_RECEIPT_LINE_MESSAGE, PI_DUPLICATE_RECEIPT_LINE);
  }
}

/** Throws PI_RECEIPT_LINE_BILLED when the STT line has no remainder left to bill. */
export function assertReceiptLineOpen(line: ReceiptLineQuantities): void {
  if (unbilledRemainder(line).lte(0)) {
    throw new BusinessError('Baris STT ini sudah tidak punya sisa yang bisa ditagih.', PI_RECEIPT_LINE_BILLED);
  }
}

/**
 * Throws PI_PARTIAL_REFAKSI when a partial billing line carries refaksi: a partial billing bills the
 * physical quantity, a weight deduction belongs on the final billing that closes the line (#13).
 */
export function assertPartialWithoutRefaksi(items: readonly { billingMode?: BillingMode | null; refaksi?: number | null }[]): void {
  if (items.some((l) => l.billingMode === 'partial' && (l.refaksi ?? 0) > 0)) {
    throw new BusinessError('Refaksi hanya boleh pada tagihan penutup, bukan tagihan bertahap.', PI_PARTIAL_REFAKSI);
  }
}

/**
 * What one invoice line billing an STT line covers and reverses. Throws PI_RECEIPT_LINE_BILLED
 * when the STT line has no remainder.
 */
export function planReceiptBilling(input: ReceiptBillingInput): ReceiptBillingPlan {
  assertReceiptLineOpen(input);
  const remainder = unbilledRemainder(input);
  const billedQty = input.billedQty.toDecimalPlaces(QTY_DP, Decimal.ROUND_HALF_UP);
  if (billedQty.lte(0)) {
    throw new Error('planReceiptBilling: billed quantity must be above 0');
  }
  if (billedQty.gt(remainder)) {
    throw new Error('planReceiptBilling: billed quantity exceeds the unbilled remainder (check assertWithinUnbilled first)');
  }

  const mode: BillingMode = input.mode ?? 'final';
  if (mode === 'partial' && billedQty.lt(remainder)) {
    return {
      covered: billedQty,
      accrualReversed: receiptLineAccrual(billedQty, input.lockedUnitCost),
      closes: false,
    };
  }
  const accrual = receiptLineAccrual(input.quantity, input.lockedUnitCost);
  return {
    covered: remainder,
    accrualReversed: accrual.minus(input.accrualReversedOthers).minus(input.accrualReturned),
    closes: true,
  };
}
