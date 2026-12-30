// Taxes to check when an asset is sold (owner answer 33): VAT when the company is PKP on the disposal day,
// and the 2.5% final income tax on land and buildings. Only a reminder: the disposal computes and posts
// neither, the accountant journals them by hand.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { vatRegimeOn, type VatRegime } from '../vat/regime';

type Tx = Prisma.TransactionClient;

export const DISPOSAL_VAT_PKP =
  'Perusahaan ini PKP. Penjualan aset dapat terutang PPN (Pasal 16D UU PPN), kecuali PPN pembeliannya memang tidak dapat dikreditkan. Isi nilai jual tanpa PPN. Bila terutang, catat dengan jurnal manual sebesar PPN di Faktur Pajak: Dr akun hasil pelepasan, Cr PPN Keluaran. Jurnal itu butuh hak Jurnal ke akun kontrol (journal.control).';
/** The company has not said whether it is PKP. */
export const DISPOSAL_VAT_UNSET =
  'Nilai jual diisi tanpa PPN dan PPN Keluaran tidak dihitung otomatis. Bila penjualan aset ini terutang PPN (Pasal 16D UU PPN), catat dengan jurnal manual terpisah sebesar PPN di Faktur Pajak: Dr akun hasil pelepasan, Cr PPN Keluaran. Jurnal itu butuh hak Jurnal ke akun kontrol (journal.control).';
export const DISPOSAL_FINAL_TAX = 'Penjualan tanah atau bangunan dikenai PPh final 2,5% dari nilai jual. Catat dengan jurnal manual.';
/** Nobody said whether the asset is land or a building. */
export const DISPOSAL_FINAL_TAX_UNKNOWN =
  'Bila aset ini tanah atau bangunan, penjualannya dikenai PPh final 2,5% dari nilai jual. Catat dengan jurnal manual.';

const VAT_WARNING: Record<VatRegime, string | null> = { PKP: DISPOSAL_VAT_PKP, UNSET: DISPOSAL_VAT_UNSET, NON_PKP: null };

/** Land (1.6.1) and buildings (1.6.2) of the standard chart, with the accounts below them. */
const LAND_OR_BUILDING_ACCOUNT = /^1\.6\.[12](\.|$)/;

/** What the asset says; without an answer its account decides, and null = not known. */
export function landOrBuildingOf(asset: { isLandOrBuilding: boolean | null; assetAccountNumber: string }): boolean | null {
  return asset.isLandOrBuilding ?? (LAND_OR_BUILDING_ACCOUNT.test(asset.assetAccountNumber) ? true : null);
}

/** The reminders of one disposal; none without proceeds, since nothing is sold. */
export function disposalTaxWarnings(facts: { proceeds: Decimal; regime: VatRegime; landOrBuilding: boolean | null }): string[] {
  if (!facts.proceeds.greaterThan(0)) return [];
  const finalTax = facts.landOrBuilding === null ? DISPOSAL_FINAL_TAX_UNKNOWN : DISPOSAL_FINAL_TAX;
  return [VAT_WARNING[facts.regime], facts.landOrBuilding === false ? null : finalTax].filter((w) => w !== null);
}

/** disposalTaxWarnings for a stored asset disposed of on `day` (YYYY-MM-DD). */
export async function loadDisposalTaxWarnings(tx: Tx, input: { assetId: string; day: string; proceeds: Decimal }): Promise<string[]> {
  if (!input.proceeds.greaterThan(0)) return [];
  const asset = await tx.fixedAsset.findUniqueOrThrow({
    where: { id: input.assetId }, select: { isLandOrBuilding: true, assetAccount: { select: { accountNumber: true } } },
  });
  return disposalTaxWarnings({
    proceeds: input.proceeds,
    regime: await vatRegimeOn(tx, input.day),
    landOrBuilding: landOrBuildingOf({ isLandOrBuilding: asset.isLandOrBuilding, assetAccountNumber: asset.assetAccount.accountNumber }),
  });
}
