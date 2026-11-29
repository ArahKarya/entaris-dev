/**
 * Price of a Purchase Order line, pure (E5-R8). One rule for the provisional cost of a receipt (STT)
 * and for the three-way match (threeWayMatchLoad.ts): the net unit price after the line discount,
 * before PPN (owner decision #3).
 */
import Decimal from 'decimal.js';
import { UNIT_COST_DP } from '../inventory/inventoryValueMath';

/** number | string | Prisma.Decimal (anything with a numeric toString). */
type Num = number | string | { toString(): string };

export interface PoPriceLine {
  estimatedRate: Num;
  /** Line discount in percent. */
  discount?: Num | null;
}

export interface PoReceiptLine extends PoPriceLine {
  unit: string;
  inventoryItemId: string | null;
}

const dec = (v: Num | null | undefined) => new Decimal(v == null || v === '' ? 0 : String(v));

/** estimatedRate x (1 − discount/100), at UNIT_COST_DP. */
export function poNetUnitPrice(poLine: PoPriceLine): Decimal {
  const factor = new Decimal(1).minus(dec(poLine.discount).div(100));
  return dec(poLine.estimatedRate).times(factor).toDecimalPlaces(UNIT_COST_DP);
}

/** Same unit of measure, ignoring case and surrounding spaces ("Kg" = "kg"). */
export function sameUnit(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * The PO line's net price as the provisional cost of a receipt line, or null when it does not apply:
 * the PO line has another unit (there is no unit conversion, so a price per ton must not value a
 * receipt in kg), is for another inventory item, or has no positive net price. A PO line without an
 * inventory item prices a receipt line of any item in the same unit.
 */
export function poReceiptUnitCost(
  poLine: PoReceiptLine,
  receiptLine: { unit: string; inventoryItemId: string },
): Decimal | null {
  if (!sameUnit(poLine.unit, receiptLine.unit)) return null;
  if (poLine.inventoryItemId && poLine.inventoryItemId !== receiptLine.inventoryItemId) return null;
  const net = poNetUnitPrice(poLine);
  return net.gt(0) ? net : null;
}
