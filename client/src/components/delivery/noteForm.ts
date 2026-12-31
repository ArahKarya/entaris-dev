/** Lines of the Surat Jalan form and the posted note it edits. */
import { DEFAULT_LINE_QUANTITY } from '@/lib/blankSalesLine';
import type { NoteType } from '../deliveryOrderBilling';
import type { NotePrice } from './notePrices';

export interface DOItem {
  id: string;
  inventoryItemId: string;
  warehouseId: string;
  itemName: string;
  quantity: number;
  unit: string;
  description: string;
  // Diisi saat baris ditarik dari SO → submit lewat endpoint generate-do
  // (otomatis kurangi SO + update status). Kosong = baris manual/standalone.
  salesOrderItemId?: string;
  /** Unit of that Sales Order line. */
  salesOrderUnit?: string;
  // Diisi saat baris datang dari Surat Jalan Sementara yang dicentang (ditarik lagi saat centang dilepas).
  fromNoteId?: string;
  /** Typed price of a sale without a Sales Order; undefined = never typed. */
  typedPrice?: NotePrice;
}

export const defaultItem = (): DOItem => ({
  id: crypto.randomUUID(),
  inventoryItemId: '',
  warehouseId: '',
  itemName: '',
  quantity: DEFAULT_LINE_QUANTITY,
  unit: 'Kg',
  description: '',
});

export interface EditedNote {
  id: string;
  doNumber: string;
  date: string;
  noteType?: NoteType;
  partyId: string;
  nomorMobil: string | null;
  driverName: string | null;
  recipientName: string | null;
  notes: string | null;
  /** Sales Order the note was made from: its customer is fixed and each line keeps its SO line. */
  salesOrderId?: string | null;
  items: Array<{
    id: string;
    inventoryItemId: string | null;
    warehouseId: string | null;
    itemName: string;
    quantity: number;
    unit: string;
    description: string | null;
    salesOrderItemId?: string | null;
    salesOrderUnit?: string | null;
    price?: number | string | null;
    priceDiscount?: number | string | null;
    priceTaxPct?: number | string | null;
  }>;
}
