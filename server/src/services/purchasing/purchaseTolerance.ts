/**
 * Purchasing tolerances, the one source for the receipt (STT) quantity cap and the three-way match
 * (threeWayMatch.ts imports from here). Pure apart from reading the environment.
 */
import Decimal from 'decimal.js';
import { logger } from '../../lib/logger';

/** number | string | Prisma.Decimal (anything with a numeric toString). */
type Num = number | string | { toString(): string };

/** Quantities are stored with 3 decimals. */
const QTY_DP = 3;

/** Unit price of a purchase invoice above the net PO price that needs an override, in percent (owner decision #2). */
export const PI_PRICE_TOLERANCE_PCT = new Decimal(2);
/** Purchase invoice quantity above the receipt: refused, no tolerance (owner decision #8). */
export const PI_QTY_TOLERANCE_PCT = new Decimal(0);

/**
 * How far an STT may go past the ordered quantity of its PO line, in percent: env
 * RECEIPT_OVER_TOLERANCE_PCT, read on every call so it can change without a release (and be stubbed in
 * a test), default 0 (owner decision #1). A value that is not a number >= 0 is ignored (logged) and 0
 * is used, so a typo never lets everything through.
 */
export function receiptOverTolerancePct(): Decimal {
  const raw = process.env.RECEIPT_OVER_TOLERANCE_PCT?.trim();
  if (!raw) return new Decimal(0);
  let pct: Decimal | null = null;
  try {
    pct = new Decimal(raw);
  } catch {
    pct = null;
  }
  if (!pct || !pct.isFinite() || pct.isNegative()) {
    logger.warn({ value: raw }, 'RECEIPT_OVER_TOLERANCE_PCT is not a number >= 0; using 0');
    return new Decimal(0);
  }
  return pct;
}

/** Most an STT may bring a PO line to: ordered qty x (1 + tolerance/100), at 3 decimals. */
export function receiptQtyLimit(poQty: Num): Decimal {
  const factor = new Decimal(1).plus(receiptOverTolerancePct().div(100));
  return new Decimal(poQty.toString()).times(factor).toDecimalPlaces(QTY_DP, Decimal.ROUND_DOWN);
}
