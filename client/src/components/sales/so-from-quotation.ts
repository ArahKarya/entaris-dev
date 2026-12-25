// Prefill for "Buat Pesanan dari Penawaran": a SalesOrderModal target without id.

type Money = string | number;

export interface QuotationForSalesOrder {
  id: string;
  quotationNumber: string;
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
    pphPct?: Money | null;
    description?: string | null;
  }> | null;
}

export interface SalesOrderPrefill {
  quotationId: string;
  quotationNumber: string;
  partyId: string;
  notes: string;
  potongan: number;
  biayaLain: number;
  taxPct: number;
  /** Total and withheld PPh of the quotation, and its PPN rates when an SO (one rate) cannot hold them. */
  source: { total: number; pph: number; mixedTaxRates: number[] };
  items: Array<{
    inventoryItemId: string;
    itemName: string;
    quantity: number;
    unit: string;
    rate: number;
    discount: number;
    description: string;
  }>;
}

/** An SO can be made from an Accepted quotation not yet billed or ordered. */
export function canCreateSalesOrderFromQuotation(q: QuotationForSalesOrder | null | undefined): boolean {
  return !!q && q.status === 'Accepted' && !q.salesInvoice && (q.salesOrders ?? []).length === 0;
}

/** PPN rates of the lines that have a value. */
function taxRates(items: NonNullable<QuotationForSalesOrder['items']>): number[] {
  const priced = items.filter((it) => Number(it.quantity) * Number(it.rate) > 0);
  return [...new Set(priced.map((it) => Number(it.taxPct ?? 0)))].sort((a, b) => a - b);
}

const pphOf = (items: NonNullable<QuotationForSalesOrder['items']>) =>
  items.reduce((sum, it) => sum + (Number(it.quantity) * Number(it.rate) * (1 - Number(it.discount ?? 0) / 100) * Number(it.pphPct ?? 0)) / 100, 0);

export function quotationToSalesOrderPrefill(q: QuotationForSalesOrder): SalesOrderPrefill {
  const rates = taxRates(q.items ?? []);
  return {
    quotationId: q.id,
    quotationNumber: q.quotationNumber,
    partyId: q.partyId,
    notes: q.notes ?? '',
    potongan: Number(q.potongan ?? 0),
    biayaLain: Number(q.biayaLain ?? 0),
    taxPct: rates.length === 1 ? rates[0]! : 0,
    source: { total: Number(q.grandTotal ?? 0), pph: pphOf(q.items ?? []), mixedTaxRates: rates.length > 1 ? rates : [] },
    items: (q.items ?? []).map((it) => ({
      inventoryItemId: it.inventoryItemId ?? '',
      itemName: it.itemName,
      quantity: Number(it.quantity),
      unit: it.unit || 'Kg',
      rate: Number(it.rate),
      discount: Number(it.discount ?? 0),
      description: it.description ?? '',
    })),
  };
}
