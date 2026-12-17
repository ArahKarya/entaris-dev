/**
 * Sales return line values: pure rules, no database. The submit (services/salesReturnSubmit.ts)
 * loads the invoice lines under the AR and invoice locks and posts what these functions decide.
 * Moved out of the submit without a change of behavior (PR-8.R1, plan step 8 §2.10); the
 * invoice-level shares a return takes back (header discount, other charges, PPN, PPh) are in
 * services/salesInvoiceMath.ts.
 */
import Decimal from 'decimal.js';
import { VALUE_DP } from './inventory/inventoryValueMath';

/** Net value of one returned line: qty × invoice rate less the line discount (before tax). */
export function returnLineAmount(quantity: number, rate: number, discountPct: number): number {
  return new Decimal(quantity)
    .mul(new Decimal(rate))
    .mul(new Decimal(1).minus(new Decimal(discountPct).div(100)))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/** Return value including line tax, for the given lines. */
export function returnTotal(lines: Array<{ amount: number; taxPct: number }>): number {
  const subtotal = lines.reduce((s, r) => s.plus(new Decimal(r.amount)), new Decimal(0));
  const tax = lines
    .reduce((s, r) => s.plus(new Decimal(r.amount).mul(new Decimal(r.taxPct).div(100))), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return subtotal.plus(tax).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

/** What earlier restocked returns of one invoice line took back of its delivery note's Out. */
export interface ReturnedFromDelivery {
  quantity: Decimal;
  value: Decimal;
}

/**
 * Value of a restocked return of `quantity` taken from a delivery note Out of `deliveredQty` that
 * took `deliveredValue` out of the book (−value_delta, the invoice's COGS): the proportional share,
 * 2 dp, never more than what earlier returns left of it; the return that brings the returned
 * quantity to the delivered quantity takes the rest, so the returns of a line add up to its COGS.
 */
export function returnLineValue(
  quantity: Decimal.Value,
  delivery: { quantity: Decimal.Value; value: Decimal.Value },
  prior: ReturnedFromDelivery,
): Decimal {
  const deliveredQty = new Decimal(delivery.quantity);
  const left = Decimal.max(new Decimal(delivery.value).minus(prior.value), 0);
  if (deliveredQty.lte(0)) return new Decimal(0);
  if (prior.quantity.plus(quantity).gte(deliveredQty)) return left;
  return Decimal.min(new Decimal(delivery.value).times(quantity).div(deliveredQty).toDecimalPlaces(VALUE_DP), left);
}
