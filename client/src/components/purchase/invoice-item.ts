// Rice-mill purchase invoice item.
// Flow: timbanganTruk (info only) → refaksi (kg deducted) → timbanganDiterima (net received)
// → rate → ppn/pph → potonganItem → hargaAkhir.
import type { LandedBasis, LandedTargetRef } from './landed-targets';
import type { VatTreatment } from './purchase-vat';

export type ItemType = 'material' | 'service';
/** How a line billing an STT line bills it (E5-R12): part of the remainder, or the closing billing. */
export type BillingMode = 'partial' | 'final';

/** What an STT line's PO agreed: net unit price (before PPN; null = none), PPN % and payment term. */
export interface PoTerms {
  poNumber: string;
  unitPrice: number | null;
  taxPct: number;
  /** YYYY-MM-DD: tells whether vatTreatment was chosen by a person (chosenTreatment). */
  poDate?: string;
  vatTreatment?: VatTreatment | null;
  paymentTermDays?: number | null;
}

export interface InvoiceItem {
  id: string;
  itemType: ItemType;          // 'material' = bahan baku w/ timbangan; 'service' = jasa/biaya
  itemName: string;
  inventoryItemId: string;
  warehouseId: string;         // gudang tujuan stock-in (material only)
  description: string;
  unit: string;
  kualitas: string;
  refaksi: number;            // kg, optional (material only)
  timbanganTruk: number;       // kg, informational only (material only)
  timbanganDiterima: number;   // kg (material) atau qty (service) — selalu jadi quantity
  rate: number;                // harga per kg (material) atau total harga per unit (service)
  taxPct: number;              // PPN % per item
  /** Credited, in the cost or shared; asked only at a PKP company. Unset = not chosen yet. */
  vatTreatment?: VatTreatment | null;
  pphPct: number;              // PPh % per item
  potonganItem: number;        // IDR per item
  nomorMobil: string;          // plat nomor mobil (material only, optional)
  /** Link ke baris STT/BPB. Kalau di-set: stok tidak dibuat ulang oleh PI
   *  (sudah diset saat STT submit). Diisi otomatis saat user pakai "Dari STT". */
  goodsReceiptItemId?: string | null;
  /** STT lines only: partial or final (closing) billing; unset = final, as the server reads it (E5-R12). */
  billingMode?: BillingMode;
  /** STT lines only: what is left to bill on the STT line (GET /goods-receipts/pending); null = unknown. */
  receiptRemainder?: number | null;
  /** STT lines only: the PO terms the price and PPN were filled in from. */
  poTerms?: PoTerms | null;
  /** Account of a line without inventory item and STT line (service / name only); '' = none picked (E5-R10). */
  accountId: string;
  /** Such a line is landed cost: spread over the STT lines instead of booked to accountId (E5-R10). */
  isLandedCost: boolean;
  /** Landed-cost line spread over STT lines it picked, of any Supplier; unset = this invoice's STT lines (E5-R14). */
  landedTargets?: LandedTargetRef[] | null;
  /** How such a line is weighed over its targets; unset = DPP. */
  landedBasis?: LandedBasis | null;
}

export const defaultItem = (type: ItemType = 'material'): InvoiceItem => ({
  id: crypto.randomUUID(),
  itemType: type,
  itemName: '',
  inventoryItemId: '',
  warehouseId: '',
  description: '',
  unit: type === 'service' ? 'pcs' : 'Kg',
  kualitas: '',
  refaksi: 0,
  timbanganTruk: 0,
  timbanganDiterima: type === 'service' ? 1 : 0,
  rate: 0,
  taxPct: 0,
  pphPct: 0,
  potonganItem: 0,
  nomorMobil: '',
  goodsReceiptItemId: null,
  accountId: '',
  isLandedCost: false,
});

// Per-item calc — mirrors server/src/services/purchaseInvoiceCalc.ts
// so the UI total matches what the backend will persist.
export interface LineCalc {
  effectiveQty: number;
  subtotal: number;
  ppn: number;
  pph: number;
  hargaAkhir: number;
}

export const computeLine = (item: InvoiceItem): LineCalc => {
  const qty = item.timbanganDiterima > 0 ? item.timbanganDiterima : 0;
  const subtotal = Math.round(qty * item.rate * 100) / 100;
  const ppn = Math.round(subtotal * (item.taxPct / 100) * 100) / 100;
  const pph = Math.round(subtotal * (item.pphPct / 100) * 100) / 100;
  const hargaAkhir = Math.round((subtotal + ppn - pph - item.potonganItem) * 100) / 100;
  return { effectiveQty: qty, subtotal, ppn, pph, hargaAkhir };
};


// Landed-cost spread — mirrors landedCostBasis / allocateLandedCost in
// server/src/services/purchaseInvoiceCalc.ts (E5-R10): each STT line is weighed by its DPP
// (subtotal − potonganItem, before PPN/PPh), shares rounded to cents, the remainder on the last line.
export const landedCostBasis = (item: InvoiceItem): number =>
  Math.round((computeLine(item).subtotal - item.potonganItem) * 100) / 100;

/** Shares of `pool` per STT line; null when a non-zero pool has no DPP to weigh it by (the server refuses it). */
export const allocateLandedCost = (lines: InvoiceItem[], pool: number): number[] | null => {
  if (pool === 0) return lines.map(() => 0);
  const bases = lines.map(landedCostBasis);
  const sum = bases.reduce((s, b) => s + b, 0);
  if (lines.length === 0 || sum <= 0 || bases.some((b) => b < 0)) return null;
  let allocated = 0;
  return bases.map((basis, idx) => {
    if (idx === bases.length - 1) return Math.round((pool - allocated) * 100) / 100;
    const share = Math.round((pool * basis / sum) * 100) / 100;
    allocated += share;
    return share;
  });
};
