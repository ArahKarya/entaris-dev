// Prefill for "Buat Proforma" from a quotation or a Sales Order: a ProformaModal target without id.

/* eslint-disable @typescript-eslint/no-explicit-any -- rows of the API, passed on as they are */
export type ProformaSource = { kind: 'quotation' | 'salesOrder'; document: any };

/** A quotation holds PPN and PPh per line, so does a Sales Order. Orders from before PPN per line have one PPN rate for all. */
export function toProformaPrefill({ kind, document: src }: ProformaSource) {
  const fromOrder = kind === 'salesOrder';
  return {
    sourceKey: src.id as string,
    quotationId: fromOrder ? src.quotationId ?? null : src.id,
    salesOrderId: fromOrder ? src.id : null,
    source: { kind, number: (fromOrder ? src.soNumber : src.quotationNumber) as string, total: Number(src.grandTotal ?? 0) },
    sourceDate: src.date as string | undefined,
    partyId: src.partyId,
    customerRefNo: src.customerRefNo ?? '',
    notes: src.notes ?? '',
    terms: src.terms ?? undefined,
    potongan: src.potongan,
    biayaLain: src.biayaLain,
    labelPotongan: src.labelPotongan,
    labelBiaya: src.labelBiaya,
    items: (src.items ?? []).map((it: any) => ({
      itemName: it.itemName, itemType: it.itemType, inventoryItemId: it.inventoryItemId,
      serviceItemId: it.serviceItemId, accountId: it.accountId, description: it.description,
      quantity: it.quantity, unit: it.unit, rate: it.rate, discount: it.discount,
      taxPct: it.taxPct ?? (fromOrder ? src.taxPct : undefined), vatStatus: it.vatStatus, pphPct: it.pphPct,
    })),
  };
}
