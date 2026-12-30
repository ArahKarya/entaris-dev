// The split of a stock count difference (rules 15 and 25): what the average shrinkage of production explains
// is normal and goes to cost of goods sold, the rest is a loss (or a surplus) that needs a reason.
import Decimal from 'decimal.js';
import type { SystemAccountRole } from '../../types/systemAccounts';

/** The account of a shortage above the normal limit. */
export const COUNT_LOSS_ROLE = 'INVENTORY_LOSS' as const satisfies SystemAccountRole;

export interface CountSplit {
  /** All four carry the sign of the difference and add up to it exactly. */
  normalQty: Decimal;
  aboveQty: Decimal;
  normalValue: Decimal;
  aboveValue: Decimal;
}

/**
 * `difference` is counted minus book, negative for a shortage, and `value` its value with the same sign.
 * Up to `limitQty` is normal. The value above the limit is rounded to 2 decimals, the normal part takes the rest.
 */
export function splitCountDifference({ difference, value, limitQty }: {
  difference: Decimal.Value;
  value: Decimal.Value;
  limitQty: Decimal.Value;
}): CountSplit {
  const qty = new Decimal(difference);
  const total = new Decimal(value);
  const zero = new Decimal(0);
  const above = Decimal.max(qty.abs().minus(Decimal.max(limitQty, 0)), 0);
  if (above.isZero()) return { normalQty: qty, aboveQty: zero, normalValue: total, aboveValue: zero };
  const aboveQty = qty.isNegative() ? above.negated() : above;
  const aboveValue = total.times(above).div(qty.abs()).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { normalQty: qty.minus(aboveQty), aboveQty, normalValue: total.minus(aboveValue), aboveValue };
}
