import type { VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError, SALES_DOC_TOTAL_NEGATIVE } from '../utils/errors';

// Lines and totals of every sales document (Sales Invoice, Sales Order, Quotation, Proforma
// Invoice): one formula, so a Sales Order and the Invoice made from it carry the same numbers
// (E4-R12). PPN and PPh are taken per line on the line amount, before the header discount (owner
// decision #32: the Invoice way); grandTotal = subtotal + PPN - PPh - potongan + biaya lain.

export { SALES_DOC_TOTAL_NEGATIVE };

/** The CHECK constraints of migration 20261202000000_sales_doc_total_check, one per document table. */
export const SALES_DOC_TOTAL_CONSTRAINTS = [
  { table: 'sales_invoices', name: 'sales_invoices_grand_total_nonneg_check' },
  { table: 'quotations', name: 'quotations_grand_total_nonneg_check' },
  { table: 'sales_orders', name: 'sales_orders_grand_total_nonneg_check' },
  { table: 'proforma_invoices', name: 'proforma_invoices_grand_total_nonneg_check' },
] as const;

export type SalesDocTable = (typeof SALES_DOC_TOTAL_CONSTRAINTS)[number]['table'];

export interface ResolvedItem {
  itemType: string;
  inventoryItemId: string | null;
  serviceItemId: string | null;
  accountId: string | null;
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  discount: number;
  amount: number;
  taxPct: number;
  pphPct: number;
  vatStatus: VatStatus | null;
  description: string | null;
}

export interface RawLineItem {
  itemType?: string | null;
  inventoryItemId?: string | null;
  serviceItemId?: string | null;
  accountId?: string | null;
  itemName: string;
  quantity: Decimal.Value;
  unit?: string | null;
  rate: Decimal.Value;
  discount?: Decimal.Value | null;
  taxPct?: Decimal.Value | null;
  pphPct?: Decimal.Value | null;
  /** The VAT status the rate belongs to (services/vat/salesLineVat.ts). */
  vatStatus?: VatStatus | null;
  description?: string | null;
}

/** Line amount: quantity x rate less the line discount (percent), rounded half up to cents. */
export function lineAmount(quantity: Decimal.Value, rate: Decimal.Value, discountPct?: Decimal.Value | null): Decimal {
  return new Decimal(quantity)
    .mul(new Decimal(rate))
    .mul(new Decimal(1).minus(new Decimal(discountPct ?? 0).div(100)))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export function resolveItems(items: RawLineItem[]): ResolvedItem[] {
  return items.map((it) => {
    const qty = new Decimal(it.quantity);
    const rate = new Decimal(it.rate);
    const discount = new Decimal(it.discount ?? 0);
    return {
      itemType: it.itemType ?? 'product',
      inventoryItemId: it.inventoryItemId || null,
      serviceItemId: it.serviceItemId || null,
      accountId: it.accountId || null,
      itemName: it.itemName,
      quantity: qty.toNumber(),
      unit: it.unit ?? 'Kg',
      rate: rate.toNumber(),
      discount: discount.toNumber(),
      amount: lineAmount(qty, rate, discount).toNumber(),
      taxPct: Number(it.taxPct ?? 0),
      pphPct: Number(it.pphPct ?? 0),
      vatStatus: it.vatStatus ?? null,
      description: it.description ?? null,
    };
  });
}

export interface TotalsLine {
  amount: Decimal.Value;
  taxPct?: Decimal.Value | null;
  pphPct?: Decimal.Value | null;
}

export interface SalesDocTotals {
  subtotal: Decimal;
  taxAmount: Decimal;
  pphAmount: Decimal;
  grandTotal: Decimal;
}

/**
 * The totals of a sales document, checked by assertSalesDocTotals: a header discount above the
 * subtotal or a negative total is a 400 SALES_DOC_TOTAL_NEGATIVE, never a stored document.
 */
export function salesDocTotals(lines: readonly TotalsLine[], potongan?: Decimal.Value | null, biayaLain?: Decimal.Value | null): SalesDocTotals {
  const subtotal = lines.reduce((sum, it) => sum.plus(new Decimal(it.amount)), new Decimal(0));
  const taxAmount = lines.reduce(
    (sum, it) => sum.plus(new Decimal(it.amount).mul(new Decimal(it.taxPct ?? 0).div(100))),
    new Decimal(0),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const pphAmount = lines.reduce(
    (sum, it) => sum.plus(new Decimal(it.amount).mul(new Decimal(it.pphPct ?? 0).div(100))),
    new Decimal(0),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const grandTotal = subtotal
    .plus(taxAmount)
    .minus(pphAmount)
    .minus(new Decimal(potongan ?? 0))
    .plus(new Decimal(biayaLain ?? 0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totals = { subtotal, taxAmount, pphAmount, grandTotal };
  assertSalesDocTotals(totals, potongan);
  return totals;
}

/** Refuses a header discount above the subtotal and a negative document total (E4-R12). */
export function assertSalesDocTotals(totals: Pick<SalesDocTotals, 'subtotal' | 'grandTotal'>, potongan?: Decimal.Value | null): void {
  const discount = new Decimal(potongan ?? 0);
  if (discount.gt(totals.subtotal)) {
    throw new BusinessError(
      `Potongan Rp ${discount.toFixed(2)} melebihi subtotal Rp ${totals.subtotal.toFixed(2)}.`,
      SALES_DOC_TOTAL_NEGATIVE,
    );
  }
  if (totals.grandTotal.lt(0)) {
    throw new BusinessError(
      `Total dokumen tidak boleh negatif (Rp ${totals.grandTotal.toFixed(2)}).`,
      SALES_DOC_TOTAL_NEGATIVE,
    );
  }
}

/** salesDocTotals as plain numbers, for the Quotation, Proforma and Sales Order routes. */
export function computeTotals(items: readonly TotalsLine[], potongan: number, biayaLain: number) {
  const t = salesDocTotals(items, potongan, biayaLain);
  return { subtotal: t.subtotal.toNumber(), taxAmount: t.taxAmount.toNumber(), pphAmount: t.pphAmount.toNumber(), grandTotal: t.grandTotal.toNumber() };
}
