import { round2 } from './purchaseOrderCalc';

export interface StoredSoTotals {
  subtotal: unknown;
  potongan: unknown;
  biayaLain: unknown;
  grandTotal: unknown;
  items?: ReadonlyArray<{ amount: unknown; pphPct?: unknown }> | null;
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** PPh of a saved Sales Order: per line, rounded once (services/salesDocTotals.ts). */
export function storedSoPph(so: Pick<StoredSoTotals, 'items'>): number {
  return round2((so.items ?? []).reduce((sum, it) => sum + (num(it.amount) * num(it.pphPct)) / 100, 0));
}

/**
 * PPN of a saved Sales Order, read back from its stored totals:
 * grandTotal + PPh − biayaLain − max(0, subtotal − potongan).
 * Current SOs (services/salesDocTotals.ts) never have potongan > subtotal, so this is
 * grandTotal + PPh − (subtotal − potongan) − biayaLain. Older SOs saved with potongan > subtotal
 * clamped the after-discount base to 0 (tax 0); the max() keeps their PPN at 0.
 */
export function storedSoTax(so: StoredSoTotals): number {
  const base = Math.max(0, num(so.subtotal) - num(so.potongan));
  return round2(num(so.grandTotal) + storedSoPph(so) - num(so.biayaLain) - base);
}
