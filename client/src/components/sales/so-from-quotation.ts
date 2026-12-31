// Prefill for "Buat Pesanan dari Penawaran": a SalesOrderModal target without id.

type Money = string | number;

export interface QuotationForSalesOrder {
  id: string;
  quotationNumber: string;
  /** Day of the quotation: it decides whether a 0% on its lines was agreed (sales-vat.ts carriedVatPct). */
  date?: string;
  partyId: string;
  status: string;
  notes?: string | null;
  potongan?: Money | null;
  biayaLain?: Money | null;
  grandTotal?: Money | null;
  salesInvoice?: { id: string } | null;
  salesOrders?: Array<{ id: string; soNumber: string }> | null;
  items?: Array<{
    inventoryItemId?: string | null;
    itemName: string;
    quantity: Money;
    unit?: string | null;
    rate: Money;
    discount?: Money | null;
    /** PPN and PPh of a quotation are per line; its header rate is always 0. */
    taxPct?: Money | null;
    vatStatus?: string | null;
    pphPct?: Money | null;
    description?: string | null;
  }> | null;
}

export interface SalesOrderPrefill {
  quotationId: string;
  quotationNumber: string;
  sourceDate?: string;
  partyId: string;
  notes: string;
  potongan: number;
  biayaLain: number;
  /** Total of the quotation. */
  source: { total: number };
  items: Array<{
    inventoryItemId: string;
    itemName: string;
    quantity: number;
    unit: string;
    rate: number;
    discount: number;
    taxPct: number;
    vatStatus?: string | null;
    pphPct: number;
    description: string;
  }>;
}

/** An SO can be made from an Accepted quotation not yet billed or ordered. */
export function canCreateSalesOrderFromQuotation(q: QuotationForSalesOrder | null | undefined): boolean {
  return !!q && q.status === 'Accepted' && !q.salesInvoice && (q.salesOrders ?? []).length === 0;
}

export function quotationToSalesOrderPrefill(q: QuotationForSalesOrder): SalesOrderPrefill {
  return {
    quotationId: q.id,
    quotationNumber: q.quotationNumber,
    sourceDate: q.date,
    partyId: q.partyId,
    notes: q.notes ?? '',
    potongan: Number(q.potongan ?? 0),
    biayaLain: Number(q.biayaLain ?? 0),
    source: { total: Number(q.grandTotal ?? 0) },
    items: (q.items ?? []).map((it) => ({
      inventoryItemId: it.inventoryItemId ?? '',
      itemName: it.itemName,
      quantity: Number(it.quantity),
      unit: it.unit || 'Kg',
      rate: Number(it.rate),
      discount: Number(it.discount ?? 0),
      taxPct: Number(it.taxPct ?? 0),
      vatStatus: it.vatStatus,
      pphPct: Number(it.pphPct ?? 0),
      description: it.description ?? '',
    })),
  };
}
