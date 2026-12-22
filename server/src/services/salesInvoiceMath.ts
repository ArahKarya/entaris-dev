/**
 * Sales invoice adjustments per line (E4-R5, plan step 8 §2.10): pure rules, no database. One
 * place for the invoice, the sales return and the return preview.
 *
 * - The invoice computes PPN and PPh from each line's `amount` before the header discount and
 *   rounds them once in the header (services/salesInvoiceSubmit.ts); there is no PPN/PPh column per
 *   invoice line. A line's PPN/PPh is the header amount split over the lines by amount × pct with
 *   the largest remainder, so the lines add up to the header exactly.
 * - The header discount (potongan) and other charges (biaya lain) move the revenue of the invoice;
 *   their net (biaya lain − potongan) is split over the lines in proportion to `amount`, the cents
 *   left over go to the largest line (owner decision #4).
 * - A return takes the quantity share of each of these line values; the return that brings the
 *   returned quantity of a line to its invoiced quantity takes what is left of it, but never more
 *   discount than its amount nor more PPh than its net value plus PPN.
 * - The return value goes to AR up to the invoice outstanding, then to a Customer credit up to the
 *   money received; whatever is left is refused (owner decision #6).
 */
import Decimal from 'decimal.js';

const MONEY_DP = 2;
const CENT = new Decimal('0.01');

export interface InvoiceMathLine {
  amount: Decimal.Value;
  taxPct: Decimal.Value;
  pphPct: Decimal.Value;
}

export interface InvoiceMathInput {
  lines: InvoiceMathLine[];
  potongan?: Decimal.Value | null;
  biayaLain?: Decimal.Value | null;
}

/** The invoice values that belong to one line. */
export interface LineAdjustment {
  amount: Decimal;
  /** The line's share of biaya lain − potongan (negative for a discount). */
  adjustmentShare: Decimal;
  /** amount + adjustmentShare: the line's revenue after the header adjustments (DPP neto). */
  netAmount: Decimal;
  taxAmount: Decimal;
  pphAmount: Decimal;
}

export interface InvoiceAdjustments {
  lines: LineAdjustment[];
  subtotal: Decimal;
  taxAmount: Decimal;
  pphAmount: Decimal;
  grandTotal: Decimal;
}

const sum = (values: Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), new Decimal(0));

/** Header PPN or PPh as the invoice posts it: Σ amount × pct / 100, rounded once. */
export function headerTax(lines: InvoiceMathLine[], pct: 'taxPct' | 'pphPct'): Decimal {
  return sum(lines.map((l) => new Decimal(l.amount).times(l[pct]).div(100)))
    .toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);
}

/**
 * Splits `total` (2 dp) over non-negative `weights` by the largest remainder: each share is the
 * exact proportional share truncated to the cent, and the cents still missing go one each to the
 * shares with the largest truncated remainder (ties: larger weight, then earlier position). The
 * shares add up to `total` exactly. A zero total gives zeros; a nonzero total over zero weights
 * cannot be split and throws.
 */
export function allocateLargestRemainder(total: Decimal.Value, weights: Decimal.Value[]): Decimal[] {
  const t = new Decimal(total);
  const w = weights.map((x) => new Decimal(x));
  if (w.some((x) => x.isNeg())) throw new Error('allocateLargestRemainder: negative weight');
  if (t.isZero()) return w.map(() => new Decimal(0));
  const totalWeight = sum(w);
  if (totalWeight.isZero()) throw new Error('allocateLargestRemainder: nonzero total over zero weights');
  const sign = t.isNeg() ? -1 : 1;
  const abs = t.abs();
  const exact = w.map((x) => abs.times(x).div(totalWeight));
  const floors = exact.map((x) => x.toDecimalPlaces(MONEY_DP, Decimal.ROUND_DOWN));
  const missing = abs.minus(sum(floors)).div(CENT).round().toNumber();
  const order = exact
    .map((x, i) => ({ i, rem: x.minus(floors[i]!), weight: w[i]! }))
    .sort((a, b) => b.rem.comparedTo(a.rem) || b.weight.comparedTo(a.weight) || a.i - b.i);
  const shares = [...floors];
  for (const { i } of order.slice(0, missing)) shares[i] = shares[i]!.plus(CENT);
  return shares.map((x) => x.times(sign));
}

/**
 * Splits `total` over `weights` in proportion, each share rounded to the cent, and the largest
 * weight (the first on a tie) takes the rest so the shares add up to `total`. Without weight the
 * whole total goes to the first line, like the invoice journal that books it on the sales account.
 */
export function allocateToLargest(total: Decimal.Value, weights: Decimal.Value[]): Decimal[] {
  const t = new Decimal(total);
  const w = weights.map((x) => new Decimal(x));
  if (w.length === 0) {
    if (!t.isZero()) throw new Error('allocateToLargest: nonzero total over no lines');
    return [];
  }
  const totalWeight = sum(w);
  const largest = w.reduce((best, x, i) => (x.gt(w[best]!) ? i : best), 0);
  const shares = w.map((x, i) => (i === largest || totalWeight.isZero()
    ? new Decimal(0)
    : t.times(x).div(totalWeight).toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP)));
  shares[largest] = t.minus(sum(shares));
  return shares;
}

/**
 * The invoice's header values split over its lines: the net of biaya lain and potongan by amount
 * (rest to the largest line), PPN and PPh by amount × pct (largest remainder). The header totals
 * are those the invoice submit posts, so Σ of each line value equals its header.
 */
export function allocateInvoiceAdjustments(input: InvoiceMathInput): InvoiceAdjustments {
  const amounts = input.lines.map((l) => new Decimal(l.amount));
  const adjustment = new Decimal(input.biayaLain ?? 0).minus(input.potongan ?? 0);
  const adjustmentShares = allocateToLargest(adjustment, amounts);
  const taxAmount = headerTax(input.lines, 'taxPct');
  const pphAmount = headerTax(input.lines, 'pphPct');
  const taxShares = allocateLargestRemainder(taxAmount, input.lines.map((l, i) => amounts[i]!.times(l.taxPct).abs()));
  const pphShares = allocateLargestRemainder(pphAmount, input.lines.map((l, i) => amounts[i]!.times(l.pphPct).abs()));
  const subtotal = sum(amounts);
  return {
    lines: amounts.map((amount, i) => ({
      amount,
      adjustmentShare: adjustmentShares[i]!,
      netAmount: amount.plus(adjustmentShares[i]!),
      taxAmount: taxShares[i]!,
      pphAmount: pphShares[i]!,
    })),
    subtotal,
    taxAmount,
    pphAmount,
    grandTotal: subtotal.plus(taxAmount).minus(pphAmount).plus(adjustment).toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP),
  };
}

/** An invoice as it was posted: its lines, header adjustments, header PPN % and grand total. */
export interface PostedInvoiceInput extends InvoiceMathInput {
  /** Header tax_pct: set only on invoices from before per-line PPN. */
  headerTaxPct?: Decimal.Value | null;
  grandTotal: Decimal.Value;
}

/**
 * The line values of an invoice as its revenue journal posted them. An invoice from before per-line
 * PPN (header tax_pct set, its lines at 0) posted grandTotal − subtotal on the largest revenue
 * account, not on PPN Keluaran: that difference is part of the line adjustment. Null when the lines
 * do not add up to the grand total any other way (the caller decides: the return refuses, a report
 * lists the invoice).
 */
export function postedInvoiceAdjustments(input: PostedInvoiceInput): InvoiceAdjustments | null {
  const posted = allocateInvoiceAdjustments(input);
  const drift = new Decimal(input.grandTotal).minus(posted.grandTotal);
  if (drift.isZero()) return posted;
  if (new Decimal(input.headerTaxPct ?? 0).isZero()) return null;
  return allocateInvoiceAdjustments({ ...input, biayaLain: new Decimal(input.biayaLain ?? 0).plus(drift) });
}

/** Σ of the values earlier active returns took from one invoice line. */
export interface ReturnedOfLine {
  quantity: Decimal.Value;
  amount: Decimal.Value;
  adjustmentShare: Decimal.Value;
  taxAmount: Decimal.Value;
  pphAmount: Decimal.Value;
}

export const NOTHING_RETURNED: ReturnedOfLine = { quantity: 0, amount: 0, adjustmentShare: 0, taxAmount: 0, pphAmount: 0 };

export interface ReturnLineValues extends LineAdjustment {
  /** netAmount + taxAmount − pphAmount: what the return takes off the Customer's side. */
  total: Decimal;
  /** This return brings the line's returned quantity to its invoiced quantity. */
  isLast: boolean;
  /**
   * Potongan and PPh of the line this return leaves untaken so that netAmount and total do not go
   * below 0. Only the closing return after returns that took none of them (those posted
   * before E4-R5 are backfilled with adjustment_share = pph_amount = 0) gets here; 0 otherwise.
   */
  residual: Decimal;
}

/** The quantity share of `lineValue`, never past what earlier returns left of it (either sign). */
function shareOf(lineValue: Decimal, left: Decimal, ratio: Decimal, isLast: boolean): Decimal {
  if (isLast) return left;
  const share = lineValue.times(ratio).toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);
  return left.isNeg() ? Decimal.min(Decimal.max(share, left), 0) : Decimal.max(Decimal.min(share, left), 0);
}

/**
 * Values of a return of `quantity` from one invoice line (its LineAdjustment and invoiced quantity),
 * after what earlier active returns of the line took (`prior`): each value is the quantity share
 * of the line value, 2 dp; the return that brings the returned quantity to the invoiced quantity
 * takes what is left of each, so the returns of a line add up to it exactly, except the potongan
 * or PPh that would take netAmount or total below 0 (reported as `residual`).
 */
export function salesReturnValues(
  line: LineAdjustment & { quantity: Decimal.Value },
  quantity: Decimal.Value,
  prior: ReturnedOfLine = NOTHING_RETURNED,
): ReturnLineValues {
  const lineQty = new Decimal(line.quantity);
  const q = new Decimal(quantity);
  const zero = new Decimal(0);
  if (lineQty.lte(0) || q.lte(0)) {
    return {
      amount: zero, adjustmentShare: zero, netAmount: zero, taxAmount: zero, pphAmount: zero, total: zero, isLast: false, residual: zero,
    };
  }
  const isLast = new Decimal(prior.quantity).plus(q).gte(lineQty);
  const ratio = q.div(lineQty);
  const take = (value: Decimal, taken: Decimal.Value) => shareOf(value, value.minus(taken), ratio, isLast);
  const amount = take(line.amount, prior.amount);
  const taxAmount = take(line.taxAmount, prior.taxAmount);
  // The closing return takes what is left, which is the whole line potongan/PPh when earlier
  // returns took none of it (legacy rows): capped so the return never goes below 0.
  const rawAdjustment = take(line.adjustmentShare, prior.adjustmentShare);
  const adjustmentShare = Decimal.max(rawAdjustment, amount.neg());
  const netAmount = amount.plus(adjustmentShare);
  const rawPph = take(line.pphAmount, prior.pphAmount);
  const pphAmount = Decimal.min(rawPph, Decimal.max(netAmount.plus(taxAmount), 0));
  const residual = adjustmentShare.minus(rawAdjustment).plus(rawPph.minus(pphAmount));
  return {
    amount, adjustmentShare, netAmount, taxAmount, pphAmount, total: netAmount.plus(taxAmount).minus(pphAmount), isLast, residual,
  };
}

export interface ReturnCreditSplit {
  /** Taken off the invoice outstanding (CR Piutang). */
  arReduce: Decimal;
  /** Given back as a Customer credit (CR Uang Muka), never more than the money received. */
  credit: Decimal;
  /** What neither covers: the return is refused while this is above 0 (owner decision #6). */
  excess: Decimal;
}

/**
 * Splits a return value over the invoice: AR down to its outstanding first, then a Customer credit
 * up to the money received on it, less the credit earlier active returns of it already gave
 * (`alreadyCredited`). `received` is Σ the invoice's active allocations, net of refund lines, plus
 * Σ its active Uang Muka applications (plan step 8 §2.10); an AR adjustment is not money received.
 */
export function splitReturnCredit(
  total: Decimal.Value,
  outstanding: Decimal.Value,
  received: Decimal.Value,
  alreadyCredited: Decimal.Value = 0,
): ReturnCreditSplit {
  const t = new Decimal(total);
  if (t.isNeg()) throw new Error('splitReturnCredit: negative return total');
  const arReduce = Decimal.min(t, Decimal.max(new Decimal(outstanding), 0));
  const rest = t.minus(arReduce);
  const room = Decimal.max(new Decimal(received).minus(alreadyCredited), 0);
  const credit = Decimal.min(rest, room);
  return { arReduce, credit, excess: rest.minus(credit) };
}
