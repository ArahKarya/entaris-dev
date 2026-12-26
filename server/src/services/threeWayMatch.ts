/**
 * Three-way match (PO ↔ STT ↔ Faktur Pembelian) — pure, non-blocking.
 *
 * Per purchase-invoice line:
 *  - qty: invoice qty vs what the linked STT line has left to bill, as threeWayMatchLoad.ts reads
 *    it (a partial billing, E5-R12, may bill less without a difference); and, when the STT
 *    line fulfils a PO line, the invoice qty summed per PO line, plus what other
 *    active invoices already billed on it (`otherBilledQty`), vs ordered qty
 *    (over-billing only — billing less than ordered is normal for partial receipts).
 *  - price: invoice unit price (after line discount, before tax) vs PO
 *    estimated rate (after PO line discount). Only when PO-linked.
 *  - tax: invoice PPN % vs the PPN % of the PO line, no tolerance. Only marked: it asks for no reason
 *    (it is no soft rule), so a PPN agreed in the PO is not forgotten silently.
 *
 * Tolerances come from purchasing/purchaseTolerance.ts (one source with the
 * receipt quantity cap); callers may pass overrides. A difference within
 * tolerance is "Sesuai". The result itself decides nothing: the posting reads it
 * through the soft rules of services/purchaseInvoiceMatch.ts (a price above the
 * PO or over-billing needs a reason or an approval note).
 */
import { PI_PRICE_TOLERANCE_PCT, PI_QTY_TOLERANCE_PCT } from './purchasing/purchaseTolerance';

/** Allowed qty difference, % of the reference qty (0 = must match exactly). */
export const MATCH_QTY_TOLERANCE_PCT = PI_QTY_TOLERANCE_PCT.toNumber();
/** Allowed unit-price difference, % of the PO net unit price. */
export const MATCH_PRICE_TOLERANCE_PCT = PI_PRICE_TOLERANCE_PCT.toNumber();

export interface MatchTolerance {
  qtyPct: number;
  pricePct: number;
}

export const DEFAULT_MATCH_TOLERANCE: MatchTolerance = {
  qtyPct: MATCH_QTY_TOLERANCE_PCT,
  pricePct: MATCH_PRICE_TOLERANCE_PCT,
};

const QTY_EPS = 0.0005; // qty stored with 3 decimals
const PRICE_EPS = 0.005; // money stored with 2 decimals

export interface MatchLineInput {
  key: string;
  itemName: string;
  unit?: string | null;
  invoiceQty: number;
  /** Net unit price (after line discount, before tax). */
  invoiceUnitPrice: number;
  /** STT line qty; null when the invoice line is not linked to an STT. */
  receiptQty: number | null;
  sttNumber?: string | null;
  poItemId: string | null;
  poNumber?: string | null;
  orderedQty: number | null;
  /** PO net unit price (estimatedRate after PO line discount). */
  poUnitPrice: number | null;
  /** PPN % of the invoice line; null/absent = not given, so not compared. */
  invoiceTaxPct?: number | null;
  /** PPN % of the PO line. */
  poTaxPct?: number | null;
  /** Qty of this PO line on other active invoices (same value on every line of the PO line); 0 when absent. */
  otherBilledQty?: number | null;
  /** E5-R12: 'partial' bills part of the STT line, so a quantity below receiptQty is no difference. */
  billingMode?: 'partial' | 'final' | null;
}

/** 'tax': only the PPN differs; next to a qty or price difference `taxDiffPct` shows it. */
export type MatchLineStatus = 'match' | 'qty' | 'price' | 'qty_price' | 'tax' | 'unlinked';
export type MatchOverallStatus = 'match' | 'variance' | 'unlinked';

export interface MatchLineResult extends MatchLineInput {
  status: MatchLineStatus;
  /** invoiceQty − receiptQty. */
  qtyDiff: number | null;
  qtyDiffPct: number | null;
  /** Invoice qty (summed over this PO line) above the ordered qty, if any. */
  overOrderedQty: number | null;
  /** invoiceUnitPrice − poUnitPrice. */
  priceDiff: number | null;
  priceDiffPct: number | null;
  /** priceDiff × invoiceQty — the line's price variance in Rp. */
  priceVarianceAmount: number | null;
  /** invoiceTaxPct − poTaxPct in percent points; 0 = the same, null = not compared. */
  taxDiffPct: number | null;
}

export interface MatchResult {
  status: MatchOverallStatus;
  tolerance: MatchTolerance;
  lines: MatchLineResult[];
  summary: {
    lines: number;
    matched: number;
    qtyVariance: number;
    priceVariance: number;
    /** Lines whose PPN differs from the PO line, whatever else differs on them. */
    taxVariance: number;
    unlinked: number;
    priceVarianceAmount: number;
  };
}

const round = (n: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON * Math.sign(n)) * f) / f;
};

/** Percentage of `diff` relative to `base`; null when base is 0. */
function pctOf(diff: number, base: number): number | null {
  if (Math.abs(base) < 1e-12) return null;
  return round((diff / Math.abs(base)) * 100, 2);
}

/** True when |diff| exceeds both the rounding epsilon and the % tolerance of base. */
export function exceedsTolerance(diff: number, base: number, tolPct: number, eps: number): boolean {
  const abs = Math.abs(diff);
  if (abs <= eps) return false;
  if (Math.abs(base) < 1e-12) return true;
  return (abs / Math.abs(base)) * 100 > tolPct + 1e-9;
}

export function computeThreeWayMatch(
  inputs: MatchLineInput[],
  tolerance: MatchTolerance = DEFAULT_MATCH_TOLERANCE,
): MatchResult {
  // Invoice qty summed per PO line (multi-STT: several invoice lines → one PO line), on top of what
  // other active invoices already billed on that PO line.
  const billedPerPoItem = new Map<string, number>();
  for (const l of inputs) {
    if (!l.poItemId) continue;
    const before = billedPerPoItem.get(l.poItemId) ?? (l.otherBilledQty ?? 0);
    billedPerPoItem.set(l.poItemId, before + l.invoiceQty);
  }

  const lines = inputs.map((l): MatchLineResult => {
    const invoiceQty = round(l.invoiceQty, 3);
    const invoiceUnitPrice = round(l.invoiceUnitPrice, 2);

    let qtyDiff: number | null = null;
    let qtyDiffPct: number | null = null;
    let qtyBad = false;
    if (l.receiptQty != null) {
      const ref = round(l.receiptQty, 3);
      qtyDiff = round(invoiceQty - ref, 3);
      qtyDiffPct = pctOf(qtyDiff, ref);
      qtyBad = exceedsTolerance(qtyDiff, ref, tolerance.qtyPct, QTY_EPS) && !(l.billingMode === 'partial' && qtyDiff < 0);
    }

    let overOrderedQty: number | null = null;
    if (l.poItemId && l.orderedQty != null) {
      const ordered = round(l.orderedQty, 3);
      const over = round((billedPerPoItem.get(l.poItemId) ?? 0) - ordered, 3);
      if (over > 0 && exceedsTolerance(over, ordered, tolerance.qtyPct, QTY_EPS)) {
        overOrderedQty = over;
        qtyBad = true;
      }
    }

    let priceDiff: number | null = null;
    let priceDiffPct: number | null = null;
    let priceVarianceAmount: number | null = null;
    let priceBad = false;
    if (l.poItemId && l.poUnitPrice != null) {
      const ref = round(l.poUnitPrice, 2);
      priceDiff = round(invoiceUnitPrice - ref, 2);
      priceDiffPct = pctOf(priceDiff, ref);
      priceVarianceAmount = round(priceDiff * invoiceQty, 2);
      priceBad = exceedsTolerance(priceDiff, ref, tolerance.pricePct, PRICE_EPS);
    }

    const taxDiffPct = l.poItemId && l.poTaxPct != null && l.invoiceTaxPct != null ? round(l.invoiceTaxPct - l.poTaxPct, 2) : null;

    const linked = l.receiptQty != null || l.poItemId != null;
    const status: MatchLineStatus = !linked
      ? 'unlinked'
      : qtyBad && priceBad
        ? 'qty_price'
        : qtyBad
          ? 'qty'
          : priceBad
            ? 'price'
            : taxDiffPct
              ? 'tax'
              : 'match';

    return {
      ...l,
      invoiceQty,
      invoiceUnitPrice,
      status,
      qtyDiff,
      qtyDiffPct,
      overOrderedQty,
      priceDiff,
      priceDiffPct,
      priceVarianceAmount,
      taxDiffPct,
    };
  });

  const summary = {
    lines: lines.length,
    matched: lines.filter((l) => l.status === 'match').length,
    qtyVariance: lines.filter((l) => l.status === 'qty' || l.status === 'qty_price').length,
    priceVariance: lines.filter((l) => l.status === 'price' || l.status === 'qty_price').length,
    taxVariance: lines.filter((l) => !!l.taxDiffPct).length,
    unlinked: lines.filter((l) => l.status === 'unlinked').length,
    priceVarianceAmount: round(
      lines.reduce((s, l) => s + (l.priceVarianceAmount ?? 0), 0),
      2,
    ),
  };

  const status: MatchOverallStatus =
    summary.qtyVariance + summary.priceVariance + summary.taxVariance > 0
      ? 'variance'
      : summary.matched > 0
        ? 'match'
        : 'unlinked';

  return { status, tolerance, lines, summary };
}
