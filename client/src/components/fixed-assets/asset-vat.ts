/**
 * PPN of an asset bought with a new acquisition journal: the form side of
 * server/src/services/assets/assetPurchaseVat.ts. The user types the price without PPN; the acquisition cost
 * is derived, here for the preview and on the server for the books.
 */
import { round2 } from '@/lib/purchaseOrderCalc';
import { asksTreatment, creditedVat, treatmentPayload, type PurchaseVat, type VatTreatment } from '../purchase/purchase-vat';

export interface AssetVatValue {
  vatPct: string;
  /** PPN in rupiah typed from the Supplier's Invoice; null = price x percentage. */
  vatAmount: string | null;
  vatTreatment: VatTreatment | null;
}

export const EMPTY_ASSET_VAT: AssetVatValue = { vatPct: '', vatAmount: null, vatTreatment: null };

type Regime = Pick<PurchaseVat, 'regime' | 'sharedPct'>;

export const assetVatRupiah = (price: number, v: AssetVatValue): number =>
  (v.vatAmount === null ? round2((price * Number(v.vatPct || 0)) / 100) : Number(v.vatAmount || 0));

export interface AssetVatSplit {
  ppn: number;
  credited: number;
  cost: number;
}

/** PPN cannot be entered yet: the company has not said whether it is PKP, so nobody knows whether it is credited. */
export const lacksVatStatus = (ppn: number, vat: Pick<PurchaseVat, 'regime'>): boolean => ppn !== 0 && vat.regime === 'UNSET';

/** The cost and the credited PPN; null while the PPN still lacks its treatment or the company its VAT status. */
export function assetVatSplit(price: number, v: AssetVatValue, vat: Regime): AssetVatSplit | null {
  const ppn = assetVatRupiah(price, v);
  if (lacksVatStatus(ppn, vat) || (asksTreatment(vat.regime, ppn) && !v.vatTreatment)) return null;
  const credited = creditedVat({ ppn, vatTreatment: v.vatTreatment }, vat);
  return { ppn, credited, cost: round2(price + ppn - credited) };
}

/** Request fields: the price with its PPN, or only the acquisition cost of a purchase without PPN. Never both. */
export function assetCostPayload(price: number, v: AssetVatValue, vat: Regime) {
  const ppn = assetVatRupiah(price, v);
  if (ppn === 0) return { acquisitionCost: price };
  const vatTreatment = treatmentPayload(vat.regime, { ppn, vatTreatment: v.vatTreatment });
  return {
    purchasePrice: price,
    ...(v.vatAmount === null ? { vatPct: Number(v.vatPct) } : { vatAmount: ppn }),
    ...(vatTreatment ? { vatTreatment } : {}),
  };
}
