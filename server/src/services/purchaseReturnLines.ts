/**
 * Purchase return values (E5-R15, plan step 7 §2.8): pure rules, no database. The submit
 * (services/purchaseReturnSubmit.ts) loads the source lines under the purchase locks and posts what
 * these functions decide.
 *
 * - From an invoice line the Supplier owes back the line's value per physical kg it billed:
 *   amount / receipt_qty_covered (the STT quantity the line closes, refaksi included), or amount /
 *   quantity for an old invoice line without STT. Its landed share is not given back (owner
 *   decision #17). The line can be returned up to that quantity less its active returns.
 *   Of the line's credited VAT the same part is taken back from TAX_INPUT.
 * - From an STT line not billed yet the return takes back the accrual on Hutang Belum Ditagih at the
 *   locked cost, up to the remainder R (services/purchaseBilling.ts). The return that takes the last
 *   of R (or of an invoice line) takes what is left of the value, so nothing stays behind in cents.
 * - The goods leave at the item's average (postOutbound); the difference from the payable value goes
 *   to PURCHASE_PRICE_VARIANCE (5.11, owner decision #18). The payable part goes to Hutang Usaha up
 *   to the invoice outstanding, the rest becomes a Supplier credit on Uang Muka Pembelian.
 */
import Decimal from 'decimal.js';
import { receiptLineAccrual } from './purchaseBilling';

const MONEY_DP = 2;
const UNIT_DP = 6;

export interface ReturnPayableInput {
  /** The invoice line amount (PPN/PPh folded in, owner decision #17). */
  amount: Decimal;
  /** Physical quantity the line covers: receipt_qty_covered, or the line quantity without STT. */
  covered: Decimal;
  /** Σ quantity / Σ ap_amount of the line's active returns. */
  returnedQty: Decimal;
  returnedAmount: Decimal;
  quantity: Decimal;
}

export interface ReturnValue {
  unitValue: Decimal;
  amount: Decimal;
}

/** What is left to return of a line: covered − returned (never below 0). */
export function returnableQty(covered: Decimal, returnedQty: Decimal): Decimal {
  return Decimal.max(covered.minus(returnedQty), 0);
}

/**
 * The payable value of `quantity` returned from an invoice line: round(quantity x amount / covered, 2),
 * or, when it returns all that is left, the amount less what earlier returns took.
 */
export function returnPayableValue(i: ReturnPayableInput): ReturnValue {
  if (i.covered.lte(0)) return { unitValue: new Decimal(0), amount: new Decimal(0) };
  const unitValue = i.amount.div(i.covered).toDecimalPlaces(UNIT_DP, Decimal.ROUND_HALF_UP);
  const closes = i.quantity.gte(returnableQty(i.covered, i.returnedQty));
  const amount = closes
    ? i.amount.minus(i.returnedAmount)
    : i.amount.times(i.quantity).div(i.covered).toDecimalPlaces(MONEY_DP, Decimal.ROUND_HALF_UP);
  return { unitValue, amount };
}

export interface ReturnAccrualInput {
  /** The STT line: Q, its locked cost c, and the remainder R not billed yet. */
  receiptQty: Decimal;
  lockedUnitCost: Decimal;
  remainder: Decimal;
  /** Σ accrual_reversed of the line's active invoice lines, and accrual_returned. */
  accrualReversed: Decimal;
  accrualReturned: Decimal;
  quantity: Decimal;
}

/**
 * The Hutang Belum Ditagih value of `quantity` returned straight from an STT line: round(quantity x
 * c, 2), or, when it takes all of R, what is left of A = round(Q x c, 2) after the invoices and the
 * earlier STT returns (the same closing rule as a final billing, purchaseBilling.ts).
 */
export function returnAccrualValue(i: ReturnAccrualInput): ReturnValue {
  const amount = i.quantity.gte(i.remainder)
    ? receiptLineAccrual(i.receiptQty, i.lockedUnitCost).minus(i.accrualReversed).minus(i.accrualReturned)
    : receiptLineAccrual(i.quantity, i.lockedUnitCost);
  return { unitValue: i.lockedUnitCost, amount };
}

/** Hutang Usaha takes the payable value up to the invoice outstanding; the rest is a Supplier credit. */
export function splitReturnPayable(payable: Decimal, outstanding: Decimal): { apReduce: Decimal; credit: Decimal } {
  const apReduce = Decimal.max(Decimal.min(payable, outstanding), 0);
  return { apReduce, credit: payable.minus(apReduce) };
}

/** The ids that more than one line of one return names. */
export function repeatedReturnLineIds(items: readonly { purchaseInvoiceItemId?: string | null; goodsReceiptItemId?: string | null }[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const item of items) {
    const id = item.purchaseInvoiceItemId ?? item.goodsReceiptItemId;
    if (!id) continue;
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return [...repeated];
}

export interface ReturnJournalInput {
  partyId: string;
  description: string;
  accounts: { ap: string; vendorDeposit: string; accruedPayable: string; variance: string };
  /** Credited VAT taken back, and its account; null when there is none. */
  vat?: { accountId: string; amount: Decimal } | null;
  apReduce: Decimal;
  credit: Decimal;
  accrual: Decimal;
  /** Value the goods took out of stock, per inventory account (positive). */
  inventoryCredit: ReadonlyMap<string, Decimal>;
}

export interface ReturnJournalLine {
  accountId: string;
  debit: string;
  credit: string;
  partyId: string | null;
  description: string;
}

/**
 * Lines of JV-<RB>: DR Hutang Usaha / Uang Muka Pembelian / Hutang Belum Ditagih (with the Supplier),
 * CR inventory per account, CR the credited VAT, and the difference (inventory + VAT − payable value) on 5.11, debit
 * when the goods left above the value the Supplier gives back. Lines of 0 are left out. Returns the
 * signed variance (debit +) with the lines.
 */
export function purchaseReturnJournalLines(i: ReturnJournalInput): { lines: ReturnJournalLine[]; variance: Decimal } {
  const payable = i.apReduce.plus(i.credit).plus(i.accrual);
  const inventory = [...i.inventoryCredit.values()].reduce((s, v) => s.plus(v), new Decimal(0));
  const variance = inventory.plus(i.vat?.amount ?? 0).minus(payable);
  const line = (accountId: string, signed: Decimal, partyId: string | null): ReturnJournalLine => ({
    accountId,
    debit: signed.gt(0) ? signed.toFixed(MONEY_DP) : '0',
    credit: signed.lt(0) ? signed.neg().toFixed(MONEY_DP) : '0',
    partyId,
    description: i.description,
  });
  const lines = [
    line(i.accounts.ap, i.apReduce, i.partyId),
    line(i.accounts.vendorDeposit, i.credit, i.partyId),
    line(i.accounts.accruedPayable, i.accrual, i.partyId),
    ...[...i.inventoryCredit].map(([accountId, v]) => line(accountId, v.neg(), null)),
    ...(i.vat ? [line(i.vat.accountId, i.vat.amount.neg(), null)] : []),
    line(i.accounts.variance, variance, null),
  ].filter((l) => l.debit !== '0' || l.credit !== '0');
  return { lines, variance };
}
