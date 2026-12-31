/** The lines of the document a return names, as the form shows them: of an Invoice, or of a Surat Jalan before billing. */
import type { TFunction } from 'i18next';
import { formatNumber, formatRupiah } from '@/lib/format';

export type NoteTypeName = 'SALES' | 'SAMPLE' | 'DONATION' | 'REPLACEMENT' | 'CONSIGNMENT_RETURN';

interface EligibleLine {
  itemName: string;
  isInventory: boolean;
  warehouseName: string | null;
  unit: string;
  quantity: number;
  alreadyReturned: number;
  remaining: number;
}

/** GET /sales-returns/eligible/:invoiceId. */
export interface EligibleInvoice {
  invoice: { id: string; invoiceNumber: string; outstanding: number; grandTotal: number };
  lines: (EligibleLine & { salesInvoiceItemId: string; rate: number; discount: number; taxPct: number })[];
}

/** GET /sales-returns/eligible-delivery/:deliveryOrderId. */
export interface EligibleDelivery {
  deliveryOrder: { id: string; doNumber: string; date: string; noteType: NoteTypeName; customer: { id: string; name: string } };
  lines: (EligibleLine & { deliveryOrderItemId: string; billed: number; closed: number })[];
}

/** One row of the form. */
export interface ReturnableLine {
  id: string;
  itemName: string;
  /** Price, warehouse, or what already happened to the line. */
  detail: string;
  isInventory: boolean;
  unit: string;
  quantity: number;
  remaining: number;
}

export interface ReturnLineState {
  qty: string;
  restock: boolean;
}

const QTY_TOLERANCE = 1e-9;
type T = TFunction<['sales', 'deliveryReturn', 'delivery']>;

export const isAboveRemaining = (line: ReturnableLine, state: ReturnLineState | undefined): boolean => Number(state?.qty ?? 0) > line.remaining + QTY_TOLERANCE;

const row = (id: string, line: EligibleLine, detail: (string | null | false)[]): ReturnableLine => ({
  id, itemName: line.itemName, isInventory: line.isInventory, unit: line.unit, quantity: line.quantity, remaining: line.remaining,
  detail: [...detail, line.warehouseName].filter(Boolean).join(' · '),
});

export const invoiceLines = (lines: EligibleInvoice['lines'], t: T): ReturnableLine[] => lines.map((l) => row(l.salesInvoiceItemId, l, [
  `${formatRupiah(l.rate)}/${l.unit}`,
  l.discount > 0 && t('salesReturnModal.table.discount', { value: l.discount }),
  l.taxPct > 0 && t('salesReturnModal.table.tax', { value: l.taxPct }),
]));

export const deliveryLines = (lines: EligibleDelivery['lines'], t: T): ReturnableLine[] => lines.map((l) => {
  const used = (key: 'billed' | 'returned' | 'closed', qty: number) => qty > 0 && t(`deliveryReturn:form.used.${key}`, { qty: formatNumber(qty, { maxDecimals: 3 }), unit: l.unit });
  return row(l.deliveryOrderItemId, l, [used('billed', l.billed), used('returned', l.alreadyReturned), used('closed', l.closed)]);
});
