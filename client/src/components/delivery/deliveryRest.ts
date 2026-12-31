/** The unbilled rest of a Surat Jalan as GET /delivery-orders/:id sends it (server: services/deliveryRestView.ts). */
export type RestCloseKind = 'SHORT' | 'NOT_CHARGED';
export const REST_CLOSE_KINDS: readonly RestCloseKind[] = ['SHORT', 'NOT_CHARGED'];

export interface RestClosure {
  id: string;
  no: number;
  kind: RestCloseKind;
  reason: string;
  closedDay: string;
  closedByName: string | null;
  vat: string;
  reopenedDay: string | null;
  reopenedByName: string | null;
  reopenReason: string | null;
  lines: { deliveryOrderItemId: string; quantity: string }[];
}

export interface DeliveryRest {
  lines: { deliveryOrderItemId: string; open: string; net: string; vat: string; problem: 'DO_PRICE_MISSING' | 'DO_VAT_MISSING' | null }[];
  net: string;
  vat: string;
  closures: RestClosure[];
  accruals: { month: string; net: string; vat: string; accrualNumber: string; reversalNumber: string }[];
}

/** Shortest reason the server takes. */
export const REST_REASON_MIN = 10;

export interface RestItem {
  id: string;
  itemName: string;
  unit: string;
}

/** "40 Sak Beras, 5 Kg Dedak". */
export const restText = (lines: readonly { deliveryOrderItemId: string; quantity: string }[], items: readonly RestItem[], locale: string): string =>
  lines.map((line) => {
    const item = items.find((i) => i.id === line.deliveryOrderItemId);
    return `${Number(line.quantity).toLocaleString(locale, { maximumFractionDigits: 3 })} ${item?.unit ?? ''} ${item?.itemName ?? ''}`.trim();
  }).join(', ');
