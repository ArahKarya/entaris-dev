/**
 * Price of a Purchase Order line, pure (E5-R8). One rule for the provisional cost of a receipt (STT)
 * and for the three-way match (threeWayMatchLoad.ts): the net unit price after the line discount,
 * before PPN (owner decision #3). The receipt adds the VAT per unit that will not be credited (rule 2).
 */
import type { VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { UNIT_COST_DP } from '../inventory/inventoryValueMath';
import type { VatRegime } from '../vat/regime';

/** number | string | Prisma.Decimal (anything with a numeric toString). */
type Num = number | string | { toString(): string };

export interface PoPriceLine {
  estimatedRate: Num;
  /** Line discount in percent. */
  discount?: Num | null;
}

export interface PoVatLine {
  taxPct: Num;
  /** Null on an order from before step 12: its receipts come in at the net price. */
  vatTreatment: VatTreatment | null;
  vatSharePct: Num | null;
}

export interface PoReceiptLine extends PoPriceLine, PoVatLine {
  unit: string;
  inventoryItemId: string | null;
}

const dec = (v: Num | null | undefined) => new Decimal(v == null || v === '' ? 0 : String(v));

/** estimatedRate x (1 − discount/100), at UNIT_COST_DP. */
export function poNetUnitPrice(poLine: PoPriceLine): Decimal {
  const factor = new Decimal(1).minus(dec(poLine.discount).div(100));
  return dec(poLine.estimatedRate).times(factor).toDecimalPlaces(UNIT_COST_DP);
}

/** The part of the line's VAT that stays in the cost of the goods, 0 to 1. */
function uncreditedPart({ vatTreatment, vatSharePct }: PoVatLine, regime: VatRegime): Decimal {
  if (regime === 'UNSET' || vatTreatment === null) return new Decimal(0);
  if (regime === 'NON_PKP' || vatTreatment === 'NON_CREDITABLE') return new Decimal(1);
  return vatTreatment === 'SHARED' ? new Decimal(1).minus(dec(vatSharePct).div(100)) : new Decimal(0);
}

/** Same unit of measure, ignoring case and surrounding spaces ("Kg" = "kg"). */
export function sameUnit(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * The PO line's net price plus its VAT that is not credited, as the provisional cost of a receipt line dated
 * in `regime`, or null when it does not apply:
 * the PO line has another unit (there is no unit conversion, so a price per ton must not value a
 * receipt in kg), is for another inventory item, or has no positive net price. A PO line without an
 * inventory item prices a receipt line of any item in the same unit.
 */
export function poReceiptUnitCost(
  poLine: PoReceiptLine,
  receiptLine: { unit: string; inventoryItemId: string },
  regime: VatRegime,
): Decimal | null {
  if (!sameUnit(poLine.unit, receiptLine.unit)) return null;
  if (poLine.inventoryItemId && poLine.inventoryItemId !== receiptLine.inventoryItemId) return null;
  const net = poNetUnitPrice(poLine);
  if (!net.gt(0)) return null;
  const vatInCost = net.times(dec(poLine.taxPct)).div(100).times(uncreditedPart(poLine, regime));
  return net.plus(vatInCost).toDecimalPlaces(UNIT_COST_DP);
}

/**
 * The price before PPN of a receipt line locked at `lockedUnitCost`, for weighing by DPP: a line priced from
 * its PO line may carry PPN that is not credited. A price typed on the receipt has no known PPN part.
 */
export function receiptPriceBeforeVat(
  lockedUnitCost: Num,
  receiptLine: { unit: string; inventoryItemId: string },
  poLine: PoReceiptLine | null,
): Decimal {
  const locked = dec(lockedUnitCost);
  if (!poLine) return locked;
  // The company's VAT status may have been corrected since, so the price itself tells whether it came from the PO.
  const fromOrder = (['PKP', 'NON_PKP'] as const).some((regime) => poReceiptUnitCost(poLine, receiptLine, regime)?.eq(locked));
  return fromOrder ? poNetUnitPrice(poLine) : locked;
}
