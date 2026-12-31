/**
 * What the Sales Orders of the picked Surat Jalan hand to the invoice: PPN rate, and the part of the
 * header discount and other charges that belongs to the goods delivered. Mirror of the server
 * (server/src/services/salesOrderBilling.ts), summed over the picked notes.
 */
export interface OrderBilling {
  id: string;
  soNumber: string;
  customerRefNo: string | null;
  subtotal: number;
  taxPct: number;
  potongan: number;
  biayaLain: number;
  grandTotal: number;
  billedAmount: number;
  billedPotongan: number;
  billedBiayaLain: number;
}

interface NoteLine {
  quantity: number | string;
  /** VAT rate to bill (sales-vat.ts notesWithVat). */
  billTaxPct?: number;
  salesOrderItem?: { rate: number | string; discount: number | string; pphPct?: number | string | null } | null;
}

export interface NoteToBill {
  items: readonly NoteLine[];
  salesOrder?: OrderBilling | null;
}

export interface OrderShare {
  id: string;
  soNumber: string;
  grandTotal: number;
  /** What this invoice should come to for the order's goods, PPN, PPh and charges included. */
  expected: number;
}

export interface NotesHeader {
  potongan: number;
  biayaLain: number;
  orders: OrderShare[];
}

/** Rounds to cents as the server stores it; a total that is a sum of floats is rounded before it is shown. */
export const cents = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

const lineValue = ({ quantity, salesOrderItem: ordered }: NoteLine) =>
  (ordered ? cents(Number(quantity) * Number(ordered.rate) * (1 - Number(ordered.discount) / 100)) : 0);
const lineTax = (line: NoteLine) => (lineValue(line) * (line.billTaxPct ?? 0)) / 100;
const linePph = (line: NoteLine) => (lineValue(line) * Number(line.salesOrderItem?.pphPct ?? 0)) / 100;

const shareUpTo = (total: number, subtotal: number, amount: number) => {
  if (subtotal <= 0 || amount <= 0) return 0;
  return amount >= subtotal ? total : Math.round((total * amount) / subtotal);
};

/** Parts of all deliveries add up to `total` and never pass it (server: headerShare). */
export function headerShare(total: number, subtotal: number, billed: number, amount: number, taken: number): number {
  const share = shareUpTo(total, subtotal, billed + amount) - shareUpTo(total, subtotal, billed);
  const left = total - taken;
  return cents(total < 0 ? Math.min(Math.max(share, left), 0) : Math.max(Math.min(share, left), 0));
}

/** Header amounts of an invoice of these notes, and per Sales Order its total and the part billed here. */
export function headerOfNotes(notes: readonly NoteToBill[]): NotesHeader {
  const orders = [...new Map(notes.flatMap((n) => (n.salesOrder ? [[n.salesOrder.id, n.salesOrder] as const] : []))).values()];
  const parts = orders.map((o) => {
    const lines = notes.filter((n) => n.salesOrder?.id === o.id).flatMap((n) => n.items);
    const amount = lines.reduce((s, l) => s + lineValue(l), 0);
    const pph = lines.reduce((s, l) => s + linePph(l), 0);
    const potongan = headerShare(o.potongan, o.subtotal, o.billedAmount, amount, o.billedPotongan);
    const biayaLain = headerShare(o.biayaLain, o.subtotal, o.billedAmount, amount, o.billedBiayaLain);
    const tax = lines.reduce((s, l) => s + lineTax(l), 0);
    return { id: o.id, soNumber: o.soNumber, grandTotal: o.grandTotal, expected: cents(amount + tax - pph - potongan + biayaLain), potongan, biayaLain };
  });
  return {
    potongan: cents(parts.reduce((s, p) => s + p.potongan, 0)),
    biayaLain: cents(parts.reduce((s, p) => s + p.biayaLain, 0)),
    orders: parts.map(({ id, soNumber, grandTotal, expected }) => ({ id, soNumber, grandTotal, expected })),
  };
}
