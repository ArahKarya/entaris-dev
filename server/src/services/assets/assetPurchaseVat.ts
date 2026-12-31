// The VAT of a fixed asset bought with a new acquisition journal (step 12, rule 2). The caller gives the
// price without PPN, the PPN and its treatment; the acquisition cost is derived here, never typed next to
// them: price + PPN that is not credited. The credited part goes to PPN Masukan. Everything is stored on the
// asset, so a later change of the company settings changes nothing old. An asset bought through a Purchase
// Invoice has its PPN on the invoice line, one linked to a journal or taken over as opening has it in that
// journal or in the past: those take no VAT fields.
import type { Prisma, VatTreatment } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { creditsVat, VAT_CREDIT_NOT_PKP } from '../purchasing/purchaseLineVat';
import { splitInputVat, VAT_TREATMENT_REQUIRED } from '../vat/inputVat';
import { loadVatSettings, regimeOf, type VatSettings } from '../vat/regime';

type Db = Pick<Prisma.TransactionClient, 'companySettings'>;

/** Error code (400): VAT fields on a source that has its VAT elsewhere, or without a purchase price. */
export const ASSET_VAT_NOT_APPLICABLE = 'ASSET_VAT_NOT_APPLICABLE';
/** Error code (400): the PPN in rupiah and the PPN percentage do not agree. */
export const ASSET_VAT_MISMATCH = 'ASSET_VAT_MISMATCH';

/** The purchase fields of a registration; all left out = the acquisition cost is typed as it is. */
export interface AssetPurchaseInput {
  /** Price without PPN. */
  purchasePrice?: number;
  vatPct?: number;
  /** PPN in rupiah as on the Supplier's Invoice; left out = purchasePrice x vatPct. */
  vatAmount?: number;
  vatTreatment?: VatTreatment | null;
}

export interface AssetPurchaseVat {
  price: Decimal;
  vatPct: Decimal | null;
  vatAmount: Decimal;
  treatment: VatTreatment | null;
  sharePct: Decimal | null;
  /** The part on PPN Masukan. */
  credited: Decimal;
  /** price + vatAmount - credited. */
  cost: Decimal;
}

/** Error code (400): PPN while the company has not filled in its VAT status, so nobody knows whether it is credited. */
export const ASSET_VAT_STATUS_UNSET = 'ASSET_VAT_STATUS_UNSET';

/** The Invoice may round the PPN to whole rupiah. */
const VAT_TOLERANCE = new Decimal(1);
const ZERO = new Decimal(0);

const givesVat = (p: AssetPurchaseInput): boolean =>
  p.purchasePrice !== undefined || p.vatPct !== undefined || p.vatAmount !== undefined || (p.vatTreatment ?? null) !== null;

/** PPN of the purchase in rupiah: as typed, else price x percentage, rounded HALF_UP. */
export function assetVatAmount({ purchasePrice = 0, vatPct, vatAmount }: AssetPurchaseInput): Decimal {
  const byRate = vatPct === undefined ? null : new Decimal(purchasePrice).times(vatPct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (vatAmount === undefined) return byRate ?? ZERO;
  const typed = new Decimal(vatAmount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (byRate && typed.minus(byRate).abs().greaterThan(VAT_TOLERANCE)) {
    throw new BusinessError(
      `PPN Rp ${typed.toFixed(2)} tidak sama dengan ${new Decimal(vatPct!).toString()}% dari harga beli (Rp ${byRate.toFixed(2)}). Isi salah satunya saja, sesuai Invoice Supplier.`,
      ASSET_VAT_MISMATCH,
    );
  }
  return typed;
}

function treatmentOf({ vatTreatment }: AssetPurchaseInput, regime: ReturnType<typeof regimeOf>): VatTreatment {
  if (regime === 'UNSET') {
    throw new BusinessError(
      'Status PKP perusahaan belum diisi di Pengaturan > Perusahaan, jadi PPN pembelian aset belum bisa dicatat. Isi statusnya dulu.', ASSET_VAT_STATUS_UNSET,
    );
  }
  if (regime !== 'PKP') {
    if (creditsVat(vatTreatment)) {
      throw new BusinessError(
        'Perusahaan tidak berstatus PKP pada tanggal perolehan, jadi PPN pembelian aset masuk harga perolehan dan tidak bisa dikreditkan.', VAT_CREDIT_NOT_PKP,
      );
    }
    return 'NON_CREDITABLE';
  }
  if (!vatTreatment) {
    throw new BusinessError('Pilih perlakuan PPN aset ini: dikreditkan, tidak dikreditkan, atau dipakai bersama.', VAT_TREATMENT_REQUIRED);
  }
  return vatTreatment;
}

/** Splits the VAT of one purchase by the company's status on `day`; null when no VAT field was given. */
export function assetPurchaseVat(
  input: AssetPurchaseInput, { source, day, settings }: { source: string; day: string; settings: VatSettings },
): AssetPurchaseVat | null {
  if (!givesVat(input)) return null;
  if (source !== 'NEW_JOURNAL') {
    throw new BusinessError(
      'Harga beli dan PPN hanya diisi untuk aset dengan jurnal perolehan baru. PPN aset dari Invoice Pembelian diatur di baris Invoice-nya; aset dari jurnal yang sudah ada atau saldo awal memakai harga perolehannya.',
      ASSET_VAT_NOT_APPLICABLE,
    );
  }
  if (input.purchasePrice === undefined) {
    throw new BusinessError('Isi harga beli tanpa PPN (purchasePrice) bila mengisi PPN aset.', ASSET_VAT_NOT_APPLICABLE);
  }
  const price = new Decimal(input.purchasePrice).toDecimalPlaces(2);
  const vatAmount = assetVatAmount(input);
  const vatPct = input.vatPct === undefined ? null : new Decimal(input.vatPct);
  const regime = regimeOf(settings, day);
  if (vatAmount.isZero()) return { price, vatPct, vatAmount, treatment: null, sharePct: null, credited: ZERO, cost: price };
  const treatment = treatmentOf(input, regime);
  const sharePct = treatment === 'SHARED' ? settings.sharedVatCreditPct : null;
  const { credited, inCost } = splitInputVat({ vat: vatAmount, treatment, sharePct, regime });
  return { price, vatPct, vatAmount, treatment, sharePct, credited, cost: price.plus(inCost) };
}

/** Settings for assetPurchaseVat, read only when one of `inputs` has VAT fields. */
export async function loadAssetVatSettings(db: Db, inputs: readonly AssetPurchaseInput[]): Promise<VatSettings> {
  return inputs.some(givesVat)
    ? loadVatSettings(db)
    : { taxStatus: null, pkpSince: null, pkpUntil: null, defaultVatPct: null, sharedVatCreditPct: null };
}

/** The columns of fixed_assets that keep the split. */
export const assetVatColumns = (p: AssetPurchaseVat) => ({
  purchasePrice: p.price.toFixed(2),
  vatPct: p.vatPct?.toString() ?? null,
  vatAmount: p.vatAmount.toFixed(2),
  vatTreatment: p.treatment,
  vatSharePct: p.sharePct?.toString() ?? null,
  vatCredited: p.credited.toFixed(2),
});
