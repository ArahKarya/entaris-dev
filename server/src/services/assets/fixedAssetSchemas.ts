// Bodies of the fixed asset routes (routes/fixedAssets.ts); the summary of an AIRA request that waits
// for approval reads a request with the same ones (mcp/requestFinance.ts).
import Decimal from 'decimal.js';
import { z } from 'zod';
import { VatTreatmentField } from '../../utils/schemas';
import { assetVatAmount } from './assetPurchaseVat';
import { REGISTRATION_SOURCES } from './fixedAssetAcquisition';
import { DEPRECIATION_METHODS } from './fixedAssetCreate';
import { DISPOSAL_KINDS } from './fixedAssetDisposal';
import { CLOSED_MONTHS_DECISIONS } from './fixedAssetOpening';

// Optional EAM asset link (GaAsset id); '' or null = not linked.
export const GaAssetIdField = z.string().trim().max(100).nullable().optional();

/** Fields of a registration, before the rule on the cost (withAcquisitionCost). */
export const FixedAssetFields = z.object({
  name: z.string().min(1, 'Nama aset wajib diisi.').max(200),
  category: z.string().min(1, 'Kategori wajib diisi.').max(100),
  description: z.string().max(500).nullable().optional(),
  acquisitionDate: z.string().min(1, 'Tanggal akuisisi wajib diisi.'),
  // Left out when purchasePrice is given: the server derives it.
  acquisitionCost: z.coerce.number().positive('Harga perolehan harus lebih dari 0.').optional(),
  // Not needed for method none, like the two depreciation accounts; services/assets/fixedAssetCreate.ts
  // refuses a depreciated asset without them.
  usefulLifeMonths: z.coerce.number().int().positive('Umur ekonomis (bulan) harus lebih dari 0.').max(1200).optional(),
  salvageValue: z.coerce.number().min(0).optional().default(0),
  depreciationMethod: z.enum(DEPRECIATION_METHODS).optional().default('straight_line'),
  assetAccountId: z.string().uuid('assetAccountId harus UUID valid.'),
  depreciationAccountId: z.string().uuid('depreciationAccountId harus UUID valid.').nullable().optional(),
  accumulatedDepAccountId: z.string().uuid('accumulatedDepAccountId harus UUID valid.').nullable().optional(),
  acquisitionSource: z.enum(REGISTRATION_SOURCES, { error: 'Sumber perolehan wajib dipilih: NEW_JOURNAL (buat jurnal perolehan), LINK_JOURNAL (tautkan jurnal yang sudah ada), LINK_PI (tautkan Invoice Pembelian), atau OPENING (saldo awal aset).' }),
  counterAccountId: z.string().uuid('counterAccountId harus UUID valid.').nullable().optional(),
  acquisitionJournalEntryId: z.string().uuid('acquisitionJournalEntryId harus UUID valid.').nullable().optional(),
  acquisitionPurchaseInvoiceId: z.string().uuid('acquisitionPurchaseInvoiceId harus UUID valid.').nullable().optional(),
  // No coercion: null would become 0, and an opening of 0 is a statement about the ledger.
  openingAccumulated: z.number().min(0, 'Akumulasi penyusutan awal tidak boleh negatif.').nullable().optional(),
  remainingMonths: z.number().int().min(0).max(1200).nullable().optional(),
  alreadyInGl: z.boolean().optional().default(false),
  confirmNotInGl: z.boolean().optional().default(false),
  closedMonths: z.enum(CLOSED_MONTHS_DECISIONS).nullable().optional(),
  // Price without PPN and the PPN of the purchase; acquisitionCost is then the price plus the PPN that is not credited.
  purchasePrice: z.coerce.number().positive('Harga beli harus lebih dari 0.').optional(),
  vatPct: z.coerce.number().min(0, 'PPN tidak boleh negatif.').max(100, 'PPN maksimal 100%.').optional(),
  vatAmount: z.coerce.number().min(0, 'PPN tidak boleh negatif.').optional(),
  vatTreatment: VatTreatmentField,
  // Left out = decided by the asset account.
  isLandOrBuilding: z.boolean().nullable().optional(),
  gaAssetId: GaAssetIdField,
});

interface CostFields { acquisitionCost?: number; purchasePrice?: number; vatPct?: number; vatAmount?: number }

/** Exactly one of the acquisition cost and the purchase price: the caller never types both. */
function refineCost({ acquisitionCost, purchasePrice }: CostFields, ctx: z.RefinementCtx): void {
  if ((acquisitionCost === undefined) !== (purchasePrice === undefined)) return;
  ctx.addIssue({
    code: 'custom',
    path: ['acquisitionCost'],
    message: acquisitionCost === undefined
      ? 'Isi harga perolehan (acquisitionCost), atau harga beli tanpa PPN (purchasePrice) dengan PPN-nya.'
      : 'Isi harga beli tanpa PPN (purchasePrice) atau harga perolehan (acquisitionCost), jangan keduanya. Harga perolehan dihitung dari harga beli dan PPN.',
  });
}

/**
 * Fills acquisitionCost of a body with a purchase price with price + PPN: what is paid, and so what the
 * approver of a held request sees. The registration takes the PPN that is credited off it (assetPurchaseVat.ts).
 */
const withCost = <T extends CostFields>(body: T): T & { acquisitionCost: number } => ({
  ...body,
  acquisitionCost: body.acquisitionCost ?? new Decimal(body.purchasePrice ?? 0).plus(paidVat(body)).toNumber(),
});

/** A PPN that contradicts its percentage is refused by the registration, which knows the row. */
function paidVat({ vatAmount, ...body }: CostFields): Decimal {
  return vatAmount === undefined ? assetVatAmount(body) : new Decimal(vatAmount);
}

export const CreateFixedAssetSchema = FixedAssetFields.superRefine(refineCost).transform(withCost);

export const DepreciateSchema = z.object({
  entryId: z.string().uuid('entryId harus UUID valid.'),
});

export const DepreciationArrearsSchema = z.object({
  entryIds: z.array(z.string().uuid('entryId harus UUID valid.')).min(1, 'Pilih minimal satu bulan penyusutan.').max(1200),
  counter: z.enum(['RETAINED_EARNINGS', 'EXPENSE']).optional().default('RETAINED_EARNINGS'),
  reason: z.string().trim().min(5, 'Alasan susulan penyusutan wajib diisi (minimal 5 karakter).').max(500),
  confirmNotInOpening: z.boolean().optional().default(false),
});

// Bulk depreciate: body { month: 'YYYY-MM' } atau kosong (default bulan
// berjalan). Post semua entry yg jatuh di bulan tsb dan belum ter-post,
// untuk aset Active.
export const BulkDepreciateSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/, "Format month harus 'YYYY-MM'.").optional(),
  dryRun: z.boolean().optional().default(false),
});

const DisposalDaySchema = z
  .string({ error: 'Tanggal pelepasan wajib diisi.' })
  .min(1, 'Tanggal pelepasan wajib diisi.')
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00.000Z`)) && new Date(`${d}T00:00:00.000Z`).toISOString().startsWith(d), 'Format tanggal harus YYYY-MM-DD.');

/** Sale proceeds without VAT. */
const DisposalAmountSchema = z.coerce
  .number({ error: 'Nilai jual harus berupa angka.' })
  .min(0, 'Nilai jual tidak boleh negatif.')
  .max(1e12, 'Nilai jual terlalu besar.')
  .optional()
  .default(0);

export const DisposeSchema = z.object({
  disposalDate: DisposalDaySchema,
  kind: z.enum(DISPOSAL_KINDS, { error: 'Jenis pelepasan wajib dipilih: SALE (dijual), SCRAP (dibuang), atau LOST (hilang).' }),
  disposalAmount: DisposalAmountSchema,
  proceedsAccountId: z.string().uuid('proceedsAccountId harus UUID valid.').nullable().optional(),
  buyerPartyId: z.string().uuid('buyerPartyId harus UUID valid.').nullable().optional(),
  notes: z.string().trim().max(500, 'Keterangan maksimal 500 karakter.').nullable().optional(),
  acknowledgeUnposted: z.boolean().optional().default(false),
  // What proves the disposal, e.g. the number of the sale letter or the minutes.
  disposalProof: z.string().trim().max(500, 'Bukti pelepasan maksimal 500 karakter.').nullable().optional(),
});

export const DisposalPreviewQuerySchema = z.object({
  disposalDate: DisposalDaySchema,
  disposalAmount: DisposalAmountSchema,
  proceedsAccountId: z.string().uuid('proceedsAccountId harus UUID valid.').optional(),
});

/** Rows of one import. Its totals are compared per account, so a file cannot be split within one account. */
export const MAX_IMPORT_ROWS = 2000;

// Import of a file: the acquisition source and its accounts or journal for all rows, the rest per row.
export const ImportFixedAssetsSchema = FixedAssetFields.pick({
  acquisitionSource: true, counterAccountId: true, acquisitionJournalEntryId: true, acquisitionPurchaseInvoiceId: true, alreadyInGl: true, confirmNotInGl: true,
}).extend({
  // From the accountant's balance sheet, per account of the file; only for opening balances the ledger does not hold yet.
  controlTotals: z.array(z.object({
    accountId: z.string().uuid('accountId harus UUID valid.'),
    amount: z.number({ error: 'Total kontrol harus berupa angka.' }).min(0, 'Total kontrol tidak boleh negatif.'),
  })).max(200).optional(),
  assets: z.array(FixedAssetFields.omit({
    acquisitionSource: true, counterAccountId: true, acquisitionJournalEntryId: true, acquisitionPurchaseInvoiceId: true, alreadyInGl: true, confirmNotInGl: true, gaAssetId: true,
  }).extend({
    // Not stored: checked against cost less opening accumulated depreciation.
    bookValue: z.number().min(0, 'Nilai buku tidak boleh negatif.').nullable().optional(),
  }).superRefine(refineCost).transform(withCost)).min(1, 'Berkas impor tidak berisi aset.').max(MAX_IMPORT_ROWS, 'Paling banyak 2.000 aset per impor.'),
});
