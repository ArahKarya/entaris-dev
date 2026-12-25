// Subtotal, PPN and PPh of a stored invoice: the one formula behind the tax report, the invoice
// detail and its PDF (the detail routes send it as `taxSummary`). Read only; nothing posts from it.
//
// A sales line stores its amount before tax. A purchase line stores its final price (`amount` =
// subtotal + PPN - PPh - potonganItem, see purchaseInvoiceCalc.ts), so its base is worked out again
// from quantity, rate and discount. Rounding follows the posted totals: per line for purchases, per
// invoice for sales.
import Decimal from 'decimal.js';
import { computePurchaseItem } from './purchaseInvoiceCalc';

type NumberLike = Decimal.Value | { toString(): string };

export interface TaxedLine {
  quantity: NumberLike;
  rate: NumberLike;
  discount?: NumberLike | null;
  amount: NumberLike;
  taxPct: NumberLike;
  pphPct: NumberLike;
  potonganItem?: NumberLike | null;
}

export interface TaxedInvoice {
  /** Header rate of invoices from before the rate moved to the lines; 0 on newer ones. */
  taxPct: NumberLike;
  grandTotal: NumberLike;
  items: readonly TaxedLine[];
}

export interface InvoiceTaxSummary {
  /** Lines before PPN, PPh and deductions, after the line discount. */
  subtotal: Decimal;
  ppn: Decimal;
  pph: Decimal;
  /** The PPN rate is on the lines; false = header rate, or no PPN. */
  perLine: boolean;
}

const D = (v: NumberLike | null | undefined): Decimal => new Decimal(v == null ? 0 : v.toString());
const cents = (v: Decimal): Decimal => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), new Decimal(0));
const share = (base: Decimal, pct: Decimal): Decimal => base.mul(pct).div(100);

interface LineTax { base: Decimal; ppn: Decimal; pph: Decimal }

const salesLine = (l: TaxedLine): LineTax => {
  const base = D(l.amount);
  return { base, ppn: share(base, D(l.taxPct)), pph: share(base, D(l.pphPct)) };
};

function purchaseLine(l: TaxedLine): LineTax {
  // Without tax the stored amount gives the base exactly, also for lines not priced as qty x rate.
  if (D(l.taxPct).isZero() && D(l.pphPct).isZero()) {
    return { base: D(l.amount).plus(D(l.potonganItem)), ppn: new Decimal(0), pph: new Decimal(0) };
  }
  const calc = computePurchaseItem({
    quantity: D(l.quantity).toNumber(),
    rate: D(l.rate).toNumber(),
    discount: D(l.discount).toNumber(),
    taxPct: D(l.taxPct).toNumber(),
    pphPct: D(l.pphPct).toNumber(),
  });
  return { base: calc.subtotal, ppn: calc.ppnAmount, pph: calc.pphAmount };
}

export function invoiceTaxSummary(side: 'sales' | 'purchase', invoice: TaxedInvoice): InvoiceTaxSummary {
  const lines = invoice.items.map(side === 'sales' ? salesLine : purchaseLine);
  const headerPct = D(invoice.taxPct);
  if (lines.length === 0) {
    const gross = D(invoice.grandTotal);
    const ppn = headerPct.gt(0) ? cents(gross.mul(headerPct).div(headerPct.plus(100))) : new Decimal(0);
    return { subtotal: gross.minus(ppn), ppn, pph: new Decimal(0), perLine: false };
  }
  const subtotal = sum(lines.map((l) => l.base));
  const perLine = invoice.items.some((l) => D(l.taxPct).gt(0));
  const ppn = perLine ? sum(lines.map((l) => l.ppn)) : headerPct.gt(0) ? share(subtotal, headerPct) : new Decimal(0);
  return { subtotal: cents(subtotal), ppn: cents(ppn), pph: cents(sum(lines.map((l) => l.pph))), perLine };
}

/** The summary as plain numbers, for the invoice detail responses. */
export function invoiceTaxSummaryView(side: 'sales' | 'purchase', invoice: TaxedInvoice) {
  const s = invoiceTaxSummary(side, invoice);
  return { subtotal: s.subtotal.toNumber(), ppn: s.ppn.toNumber(), pph: s.pph.toNumber(), perLine: s.perLine };
}
