/**
 * Loads STT/PO references for purchase-invoice lines and runs the pure
 * three-way match (services/threeWayMatch.ts). Read-only. Over-billing counts
 * the quantity other active invoices already billed on each PO line.
 *
 * The receipt quantity a line is matched against is what the STT line has left to bill (E5-R12,
 * unbilledRemainder in purchaseBilling.ts) plus what the invoice in view already covered on it: a
 * second, closing invoice for 400 of a 1.000 kg STT billed 600 before matches 400, not 1.000.
 *
 * A PO line takes part only in its own unit: an STT line in another unit (linked before receipts
 * refused a unit mismatch) is matched against its STT alone, since there is no unit conversion.
 * The PO price follows the receipt rule of poReceiptUnitCost: a PO line without a positive net
 * price has no price to compare.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { effectiveQuantity } from './purchaseInvoiceCalc';
import { computeThreeWayMatch, type MatchLineInput, type MatchResult } from './threeWayMatch';
import { poNetUnitPrice, sameUnit } from './purchasing/poPricing';
import { receiptLineBillingView } from './purchaseBilling';

type Db = Prisma.TransactionClient | typeof prisma;

/** Minimal invoice-line shape — matches both the create payload and stored rows. */
export interface MatchInvoiceLine {
  id?: string;
  itemName?: string | null;
  unit?: string | null;
  quantity: number | string | { toString(): string };
  timbanganDiterima?: number | string | { toString(): string } | null;
  rate: number | string | { toString(): string };
  discount?: number | string | { toString(): string } | null;
  /** PPN %; absent = not compared with the PO line. */
  taxPct?: number | string | { toString(): string } | null;
  /** Rupiah off the line's DPP (purchaseInvoiceCalc.ts). */
  potonganItem?: number | string | { toString(): string } | null;
  goodsReceiptItemId?: string | null;
  /** E5-R12: a partial billing of the STT line (empty = final). */
  billingMode?: 'partial' | 'final' | null;
}

const num = (v: unknown): number => (v == null || v === '' ? 0 : Number(v.toString()));

export interface MatchLoadOptions {
  /** The invoice the lines belong to (detail view): its own stored lines are not counted twice. */
  excludeInvoiceId?: string | null;
}

/**
 * Σ quantity per PO line of the lines of active (not Cancelled) invoices linked through their STT
 * line, without `excludeInvoiceId`. Stored quantities are the effective (paid) ones.
 */
export async function billedQtyByPoLine(
  db: Db,
  poItemIds: readonly string[],
  excludeInvoiceId?: string | null,
): Promise<Map<string, number>> {
  const ids = [...new Set(poItemIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.purchaseInvoiceItem.findMany({
    where: {
      goodsReceiptItem: { purchaseOrderItemId: { in: ids } },
      purchaseInvoice: { status: { not: 'Cancelled' } },
      ...(excludeInvoiceId ? { purchaseInvoiceId: { not: excludeInvoiceId } } : {}),
    },
    select: {
      quantity: true,
      goodsReceiptItem: {
        select: { unit: true, purchaseOrderItemId: true, purchaseOrderItem: { select: { unit: true } } },
      },
    },
  });
  const out = new Map<string, number>();
  for (const r of rows) {
    const gr = r.goodsReceiptItem;
    const poItemId = gr?.purchaseOrderItemId;
    // A quantity in another unit than the PO line is not billed on it (see the header).
    if (poItemId && gr.purchaseOrderItem && sameUnit(gr.purchaseOrderItem.unit, gr.unit)) out.set(poItemId, (out.get(poItemId) ?? 0) + num(r.quantity));
  }
  return out;
}

/**
 * Σ receipt_qty_covered per STT line of the lines of `invoiceId` while it is active: a cancelled
 * invoice already gave its quantity back to qty_invoiced.
 */
export async function coveredQtyByReceiptLine(
  db: Db,
  invoiceId: string | null | undefined,
  grItemIds: readonly string[],
): Promise<Map<string, Decimal>> {
  if (!invoiceId || grItemIds.length === 0) return new Map();
  const rows = await db.purchaseInvoiceItem.findMany({
    where: {
      purchaseInvoiceId: invoiceId,
      goodsReceiptItemId: { in: [...new Set(grItemIds)] },
      purchaseInvoice: { status: { not: 'Cancelled' } },
    },
    select: { goodsReceiptItemId: true, receiptQtyCovered: true },
  });
  const out = new Map<string, Decimal>();
  for (const r of rows) {
    if (!r.goodsReceiptItemId || r.receiptQtyCovered == null) continue;
    out.set(r.goodsReceiptItemId, (out.get(r.goodsReceiptItemId) ?? new Decimal(0)).plus(r.receiptQtyCovered.toString()));
  }
  return out;
}

/** Remainder of the STT line plus what the invoice in view covered on it (see the header). */
function receiptQtyInView(
  gr: { id: string; quantity: Prisma.Decimal; qtyInvoiced: Prisma.Decimal; qtyReturnedUnbilled: Prisma.Decimal },
  ownCovered: ReadonlyMap<string, Decimal>,
): number {
  return receiptLineBillingView(gr).unbilledQty.plus(ownCovered.get(gr.id) ?? 0).toNumber();
}

export async function matchPurchaseInvoiceLines(
  db: Db,
  lines: MatchInvoiceLine[],
  options: MatchLoadOptions = {},
): Promise<MatchResult> {
  const grIds = [...new Set(lines.map((l) => l.goodsReceiptItemId).filter((x): x is string => !!x))];
  const grItems = grIds.length
    ? await db.goodsReceiptItem.findMany({
        where: { id: { in: grIds } },
        select: {
          id: true,
          quantity: true,
          qtyInvoiced: true,
          qtyReturnedUnbilled: true,
          unit: true,
          goodsReceipt: { select: { sttNumber: true } },
          purchaseOrderItem: {
            select: {
              id: true,
              quantity: true,
              unit: true,
              estimatedRate: true,
              discount: true,
              taxPct: true,
              purchaseOrder: { select: { poNumber: true } },
            },
          },
        },
      })
    : [];
  const byId = new Map(grItems.map((g) => [g.id, g]));
  const poOf = (gr: (typeof grItems)[number] | undefined) =>
    gr?.purchaseOrderItem && sameUnit(gr.purchaseOrderItem.unit, gr.unit) ? gr.purchaseOrderItem : null;
  const poItemIds = grItems.map((g) => poOf(g)?.id).filter((x): x is string => !!x);
  const [otherBilled, ownCovered] = await Promise.all([
    billedQtyByPoLine(db, poItemIds, options.excludeInvoiceId),
    coveredQtyByReceiptLine(db, options.excludeInvoiceId, grIds),
  ]);

  const inputs: MatchLineInput[] = lines.map((l, idx) => {
    const gr = l.goodsReceiptItemId ? byId.get(l.goodsReceiptItemId) : undefined;
    const po = poOf(gr);
    const timb = l.timbanganDiterima == null ? null : num(l.timbanganDiterima);
    const qty = effectiveQuantity({ quantity: num(l.quantity), timbanganDiterima: timb }).toNumber();
    const disc = num(l.discount);
    // DPP per paid unit: the posting values the line after potonganItem (decision #11).
    const potonganPerUnit = qty > 0 ? num(l.potonganItem) / qty : 0;
    const poPrice = po ? poNetUnitPrice(po) : null;
    return {
      key: l.id ?? l.goodsReceiptItemId ?? String(idx),
      itemName: l.itemName ?? '',
      unit: l.unit ?? null,
      invoiceQty: qty,
      invoiceUnitPrice: num(l.rate) * (1 - disc / 100) - potonganPerUnit,
      receiptQty: gr ? receiptQtyInView(gr, ownCovered) : null,
      billingMode: gr ? (l.billingMode ?? null) : null,
      sttNumber: gr?.goodsReceipt.sttNumber ?? null,
      poItemId: po?.id ?? null,
      poNumber: po?.purchaseOrder.poNumber ?? null,
      orderedQty: po ? num(po.quantity) : null,
      poUnitPrice: poPrice && poPrice.gt(0) ? poPrice.toNumber() : null,
      invoiceTaxPct: l.taxPct == null ? null : num(l.taxPct),
      poTaxPct: po ? num(po.taxPct) : null,
      otherBilledQty: po ? (otherBilled.get(po.id) ?? 0) : null,
    };
  });

  return computeThreeWayMatch(inputs);
}
