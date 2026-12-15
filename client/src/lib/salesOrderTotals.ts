import { round2 } from './purchaseOrderCalc';

export interface StoredSoTotals {
  subtotal: unknown;
  potongan: unknown;
  biayaLain: unknown;
  grandTotal: unknown;
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * PPN of a saved Sales Order, read back from its stored totals:
 * grandTotal − biayaLain − max(0, subtotal − potongan).
 * Current SOs (services/salesDocTotals.ts) never have potongan > subtotal, so this is
 * grandTotal − (subtotal − potongan) − biayaLain. Older SOs saved with potongan > subtotal
 * clamped the after-discount base to 0 (tax 0); the max() keeps their PPN at 0.
 */
export function storedSoTax(so: StoredSoTotals): number {
  const base = Math.max(0, num(so.subtotal) - num(so.potongan));
  return round2(num(so.grandTotal) - num(so.biayaLain) - base);
}
