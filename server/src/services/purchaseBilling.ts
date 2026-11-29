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
 * Status of one STT line: Unbilled while nothing is invoiced (also a line fully returned from the
 * STT), Billed when invoiced and nothing remains, Partial otherwise.
 */
export function receiptLineBillingStatus(line: ReceiptLineQuantities): ReceiptBillingStatus {
  if (line.qtyInvoiced.lte(0)) return 'Unbilled';
  return unbilledRemainder(line).lte(0) ? 'Billed' : 'Partial';
}

/**
 * Status of an STT from its lines: Unbilled when no line is invoiced, Billed when some line is and
 * no line has a remainder, Partial otherwise.
 */
export function receiptBillingStatus(lines: readonly ReceiptLineQuantities[]): ReceiptBillingStatus {
  if (lines.every((l) => l.qtyInvoiced.lte(0))) return 'Unbilled';
  return lines.every((l) => unbilledRemainder(l).lte(0)) ? 'Billed' : 'Partial';
}

/**
 * What one invoice line billing an STT line covers and reverses. Throws PI_RECEIPT_LINE_BILLED
 * when the STT line has no remainder.
 */
export function planReceiptBilling(input: ReceiptBillingInput): ReceiptBillingPlan {
  const remainder = unbilledRemainder(input);
  if (remainder.lte(0)) {
    throw new BusinessError('Baris STT ini sudah tidak punya sisa yang bisa ditagih.', PI_RECEIPT_LINE_BILLED);
  }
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
