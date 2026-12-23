import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap, requirePermAndCapWhen } from '../middleware/auth';
import { logger } from '../lib/logger';
import { validateBody } from '../utils/validate';
import { BusinessError, handleRouteError } from '../utils/errors';
import { CancelReasonSchema } from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { reserveDocumentNumbers } from '../utils/documentNumber';
import { fiscalYearRange } from '../utils/periodGuard';
import { sumMoney } from '../utils/moneySum';
import { parseListPaging, parseSort } from '../utils/listQuery';
import { businessMonthRange, businessToday } from '../utils/businessDate';
import {
  DEFAULT_FIXED_ASSET_SORT,
  FIXED_ASSET_SORT_FIELDS,
  buildFixedAssetWhere,
  fixedAssetOrderBy,
} from '../services/fixedAssetList';
import {
  GA_ASSET_LINK_CONFLICT_MESSAGE,
  GA_ASSET_LINK_INCLUDE,
  isGaAssetLinkConflict,
  resolveGaAssetLink,
} from '../services/fixedAssetGaLink';
import { cancelDepreciationEntryInTx, FIXED_ASSET_NOT_ACTIVE } from '../services/fixedAssetDepreciationCancel';
import { acquisitionDayOf, createFixedAssetInTx, DEPRECIATION_METHODS } from '../services/assets/fixedAssetCreate';
import { acquisitionInputOf, REGISTRATION_SOURCES, registerFixedAssetInTx } from '../services/assets/fixedAssetAcquisition';
import { CLOSED_MONTHS_DECISIONS } from '../services/assets/fixedAssetOpening';
import { ASSET_CANCELLED } from '../services/assets/assetJournalLink';
import {
  CONFIRMATION_SOURCES,
  confirmLegacyAssetInTx,
  confirmLegacyAssetsInTx,
  confirmLegacyInputOf,
} from '../services/assets/fixedAssetLegacy';
import { cancelRegistrationInTx } from '../services/assets/fixedAssetRegistrationCancel';
import {
  planDepreciation,
  postDepreciationArrearsInTx,
  postDepreciationEntriesInTx,
  type DepreciationRow,
  type PostedDepreciation,
  type SkippedDepreciation,
} from '../services/assets/fixedAssetPosting';
import {
  DISPOSAL_KINDS, cancelDisposalInTx, disposeFixedAssetInTx, neverChargedMessage, planDisposal, type DisposalPlan,
} from '../services/assets/fixedAssetDisposal';
import type { PostingDay } from '../services/ledger/postingDay';

const router = Router();

/** Relations returned by both list modes (same shape as the legacy list). */
const FIXED_ASSET_LIST_INCLUDE = {
  assetAccount: { select: { id: true, accountNumber: true, name: true } },
  depreciationAccount: { select: { id: true, accountNumber: true, name: true } },
  accumulatedDepAccount: { select: { id: true, accountNumber: true, name: true } },
  user: { select: { fullName: true } },
  ...GA_ASSET_LINK_INCLUDE,
} as const;

// Optional EAM asset link (GaAsset id); '' or null = not linked.
const GaAssetIdField = z.string().trim().max(100).nullable().optional();

/** The journal that carries the asset's cost (E8-R4); null for an asset without one. */
const ACQUISITION_JOURNAL_INCLUDE = {
  acquisitionJournalEntry: { select: { id: true, entryNumber: true, date: true, status: true } },
} as const;

/** The disposal of an asset (E8-R3); all null while it is Active. */
const DISPOSAL_INCLUDE = {
  disposalJournalEntry: { select: { id: true, entryNumber: true, date: true, status: true } },
  proceedsAccount: { select: { id: true, accountNumber: true, name: true } },
  buyerParty: { select: { id: true, name: true } },
} as const;

const assetExists = async (id: string): Promise<boolean> =>
  (await prisma.fixedAsset.findUnique({ where: { id }, select: { id: true } })) !== null;

// Schemas
const CreateFixedAssetSchema = z.object({
  name: z.string().min(1, 'Nama aset wajib diisi.').max(200),
  category: z.string().min(1, 'Kategori wajib diisi.').max(100),
  description: z.string().max(500).nullable().optional(),
  acquisitionDate: z.string().min(1, 'Tanggal akuisisi wajib diisi.'),
  acquisitionCost: z.coerce.number().positive('Harga perolehan harus lebih dari 0.'),
  // Not needed for method none, like the two depreciation accounts; services/assets/fixedAssetCreate.ts
  // refuses a depreciated asset without them.
  usefulLifeMonths: z.coerce.number().int().positive('Umur ekonomis (bulan) harus lebih dari 0.').max(1200).optional(),
  salvageValue: z.coerce.number().min(0).optional().default(0),
  depreciationMethod: z.enum(DEPRECIATION_METHODS).optional().default('straight_line'),
  assetAccountId: z.string().uuid('assetAccountId harus UUID valid.'),
  depreciationAccountId: z.string().uuid('depreciationAccountId harus UUID valid.').nullable().optional(),
  accumulatedDepAccountId: z.string().uuid('accumulatedDepAccountId harus UUID valid.').nullable().optional(),
  acquisitionSource: z.enum(REGISTRATION_SOURCES, { error: 'Sumber perolehan wajib dipilih: NEW_JOURNAL (buat jurnal perolehan), LINK_JOURNAL (tautkan jurnal yang sudah ada), atau OPENING (saldo awal aset).' }),
  counterAccountId: z.string().uuid('counterAccountId harus UUID valid.').nullable().optional(),
  acquisitionJournalEntryId: z.string().uuid('acquisitionJournalEntryId harus UUID valid.').nullable().optional(),
  // No coercion: null would become 0, and an opening of 0 is a statement about the ledger.
  openingAccumulated: z.number().min(0, 'Akumulasi penyusutan awal tidak boleh negatif.').nullable().optional(),
  remainingMonths: z.number().int().min(0).max(1200).nullable().optional(),
  alreadyInGl: z.boolean().optional().default(false),
  confirmNotInGl: z.boolean().optional().default(false),
  closedMonths: z.enum(CLOSED_MONTHS_DECISIONS).nullable().optional(),
  gaAssetId: GaAssetIdField,
});

// Confirming an asset registered before acquisition sources existed; same fields as a registration.
const ConfirmLegacySchema = z.object({
  acquisitionSource: z.enum(CONFIRMATION_SOURCES, { error: 'Pilih cara memastikan aset: OPENING (saldo awal yang sudah ada di buku besar) atau LINK_JOURNAL (tautkan jurnal pembeliannya).' }),
  ...CreateFixedAssetSchema.pick({
    openingAccumulated: true, remainingMonths: true, acquisitionJournalEntryId: true, closedMonths: true,
  }).shape,
});

const ConfirmLegacyListSchema = z.object({
  assets: z.array(ConfirmLegacySchema.extend({ assetId: z.string().uuid('assetId harus UUID valid.') }))
    .min(1, 'Pilih minimal satu aset.').max(500, 'Maksimal 500 aset sekaligus.'),
});

const DepreciateSchema = z.object({
  entryId: z.string().uuid('entryId harus UUID valid.'),
});

const DepreciationArrearsSchema = z.object({
  entryIds: z.array(z.string().uuid('entryId harus UUID valid.')).min(1, 'Pilih minimal satu bulan penyusutan.').max(1200),
  counter: z.enum(['RETAINED_EARNINGS', 'EXPENSE']).optional().default('RETAINED_EARNINGS'),
  reason: z.string().trim().min(5, 'Alasan susulan penyusutan wajib diisi (minimal 5 karakter).').max(500),
  confirmNotInOpening: z.boolean().optional().default(false),
});

// Bulk depreciate: body { month: 'YYYY-MM' } atau kosong (default bulan
// berjalan). Post semua entry yg jatuh di bulan tsb dan belum ter-post,
// untuk aset Active.
const BulkDepreciateSchema = z.object({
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

const DisposeSchema = z.object({
  disposalDate: DisposalDaySchema,
  kind: z.enum(DISPOSAL_KINDS, { error: 'Jenis pelepasan wajib dipilih: SALE (dijual), SCRAP (dibuang), atau LOST (hilang).' }),
  disposalAmount: DisposalAmountSchema,
  proceedsAccountId: z.string().uuid('proceedsAccountId harus UUID valid.').nullable().optional(),
  buyerPartyId: z.string().uuid('buyerPartyId harus UUID valid.').nullable().optional(),
  notes: z.string().trim().max(500, 'Keterangan maksimal 500 karakter.').nullable().optional(),
  acknowledgeUnposted: z.boolean().optional().default(false),
});

const DisposalPreviewQuerySchema = z.object({
  disposalDate: DisposalDaySchema,
  disposalAmount: DisposalAmountSchema,
  proceedsAccountId: z.string().uuid('proceedsAccountId harus UUID valid.').optional(),
});

// Edit hanya field "soft" (label / metadata) — sengaja TIDAK include nominal
// (acquisitionCost, usefulLifeMonths, salvageValue, accounts) karena
// perubahan field tsb butuh adjustment JE + re-generate schedule yang risiko
// kebobolan double-posting. Untuk koreksi nominal: dispose + buat aset baru.
const UpdateFixedAssetSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  category: z.string().min(1).max(100).optional(),
  description: z.string().max(500).nullable().optional(),
  gaAssetId: GaAssetIdField,
});

// Bulk-create for CSV import: creates the asset and its depreciation schedule.
// Does NOT post an opening balance JE; that is recorded manually via a journal.
const BulkCreateAssetSchema = z.object({
  assets: z.array(z.object({
    name: z.string().min(1).max(200),
    category: z.string().min(1).max(100),
    description: z.string().max(500).nullable().optional(),
    acquisitionDate: z.string().min(1),
    acquisitionCost: z.coerce.number().positive(),
    usefulLifeMonths: z.coerce.number().int().positive().max(1200),
    salvageValue: z.coerce.number().min(0).optional().default(0),
    assetAccountId: z.string().uuid(),
    depreciationAccountId: z.string().uuid(),
    accumulatedDepAccountId: z.string().uuid(),
  })).min(1).max(500),
});

// GET / — fixed asset register.
// Legacy (no `page`): bare array of every matching asset (exact status /
// category), newest first — unchanged for existing callers.
// Paged (`page` sent): page, limit (≤500), search, status (Active | Disposed |
// Cancelled), acquisitionSource (LEGACY = still to be confirmed), category, startDate/endDate (acquisition date), sort (see
// FIXED_ASSET_SORT_FIELDS, "-" = desc) → { data, total, page, limit }.
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    if (query.page !== undefined) {
      const filter = buildFixedAssetWhere(query);
      if (!filter.ok) return res.status(400).json({ error: filter.error });
      const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 500 });
      const sort = parseSort(query.sort, FIXED_ASSET_SORT_FIELDS, DEFAULT_FIXED_ASSET_SORT);
      const [data, total] = await Promise.all([
        prisma.fixedAsset.findMany({
          where: filter.where,
          include: FIXED_ASSET_LIST_INCLUDE,
          orderBy: fixedAssetOrderBy(sort),
          skip,
          take: limit,
        }),
        prisma.fixedAsset.count({ where: filter.where }),
      ]);
      return res.json({ data, total, page, limit });
    }

    const { status, category } = req.query;
    const where: any = {};
    if (status) where.status = status;
    if (category) where.category = category;

    const assets = await prisma.fixedAsset.findMany({
      where,
      include: {
        assetAccount: { select: { id: true, accountNumber: true, name: true } },
        depreciationAccount: { select: { id: true, accountNumber: true, name: true } },
        accumulatedDepAccount: { select: { id: true, accountNumber: true, name: true } },
        user: { select: { fullName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.json(assets);
  } catch (error) {
    logger.error(error, 'GET /fixed-assets error');
    return res.status(500).json({ error: 'Gagal mengambil data aset tetap.' });
  }
});

// GET /categories — distinct categories
router.get('/categories', async (_req, res) => {
  try {
    const cats = await prisma.fixedAsset.findMany({
      select: { category: true },
      distinct: ['category'],
      orderBy: { category: 'asc' },
    });
    res.json(cats.map((c) => c.category));
  } catch {
    res.status(500).json({ error: 'Gagal mengambil kategori.' });
  }
});

// GET /:id — single asset with depreciation schedule
router.get('/:id', async (req, res) => {
  try {
    const asset = await prisma.fixedAsset.findUnique({
      where: { id: req.params.id },
      include: {
        assetAccount: { select: { id: true, accountNumber: true, name: true } },
        depreciationAccount: { select: { id: true, accountNumber: true, name: true } },
        accumulatedDepAccount: { select: { id: true, accountNumber: true, name: true } },
        depreciationEntries: { orderBy: { seq: 'asc' } },
        user: { select: { fullName: true } },
        ...ACQUISITION_JOURNAL_INCLUDE,
        ...DISPOSAL_INCLUDE,
        ...GA_ASSET_LINK_INCLUDE,
      },
    });
    if (!asset) return res.status(404).json({ error: 'Aset tidak ditemukan.' });
    res.json(asset);
  } catch {
    res.status(500).json({ error: 'Gagal mengambil data aset.' });
  }
});

/** Arrears post against retained earnings: the right of POST /:id/depreciation/arrears. */
const arrearsGate = requirePermAndCapWhen((req) => req.body?.closedMonths === 'ARREARS', 'fixed_assets', 'journal.control');

// POST / — register a fixed asset with the journal that carries its cost: acquisitionSource
// NEW_JOURNAL posts it (counterAccountId), LINK_JOURNAL points at one posted before
// (acquisitionJournalEntryId), OPENING registers one owned before the cut-over date. 409 until the caller
// decides: CLOSED_MONTHS_UNDECIDED (closedMonths; ARREARS requires journal.control, like
// /:id/depreciation/arrears), OPENING_MAY_DUPLICATE (confirmNotInGl). See
// services/assets/fixedAssetAcquisition.ts and fixedAssetOpening.ts.
router.post('/', arrearsGate, async (req: AuthRequest, res) => {
  const body = validateBody(CreateFixedAssetSchema, req.body, res);
  if (!body) return;
  try {
    const link = await resolveGaAssetLink(prisma, body.gaAssetId);
    if (!link.ok) return res.status(link.status).json({ error: link.error });

    const acquisitionDay = acquisitionDayOf(body.acquisitionDate);
    const acquisition = acquisitionInputOf(body);
    const asset = await prisma.$transaction(async (tx) => {
      const { id } = await registerFixedAssetInTx(tx, { ...body, acquisitionDay, acquisition, gaAssetId: link.gaAssetId }, req.user!.userId);
      return tx.fixedAsset.findUniqueOrThrow({
        where: { id },
        include: {
          assetAccount: { select: { id: true, accountNumber: true, name: true } },
          depreciationAccount: { select: { id: true, accountNumber: true, name: true } },
          accumulatedDepAccount: { select: { id: true, accountNumber: true, name: true } },
          ...ACQUISITION_JOURNAL_INCLUDE,
          ...GA_ASSET_LINK_INCLUDE,
        },
      });
    }, { timeout: 60_000 });

    res.status(201).json(asset);
  } catch (error) {
    if (isGaAssetLinkConflict(error)) return res.status(409).json({ error: GA_ASSET_LINK_CONFLICT_MESSAGE });
    return handleRouteError(res, error, 'POST /fixed-assets error', 'Gagal membuat aset tetap.');
  }
});

/** One row of a bulk run or its preview. */
const depreciationItem = (r: DepreciationRow) => ({
  entryId: r.entryId,
  assetId: r.assetId,
  assetNumber: r.assetNumber,
  name: r.assetName,
  category: r.category,
  amount: Number(r.amount),
  periodDate: r.periodDate,
});
const plannedItem = (r: DepreciationRow & { posting: PostingDay }) => ({ ...depreciationItem(r), journalDate: r.posting.day });
const postedItem = (r: PostedDepreciation) => ({ ...plannedItem(r), journalEntryId: r.journalEntryId, entryNumber: r.entryNumber });

/** Sums up the rows a run held back, with the reason of the first one. */
function skippedNote(skipped: readonly SkippedDepreciation[]): string {
  const [first] = skipped;
  return `${skipped.length} entry dilewati, antara lain ${first.assetNumber}: ${first.message}`;
}

// POST /:id/depreciate — post one row of the asset's depreciation schedule. The month rule and the
// refusals (DEPRECIATION_*, FIXED_ASSET_NOT_ACTIVE, STALE_STATUS, PERIOD_LOCKED) are in
// services/assets/fixedAssetPosting.ts.
router.post('/:id/depreciate', async (req: AuthRequest, res) => {
  const body = validateBody(DepreciateSchema, req.body, res);
  if (!body) return;
  try {
    const posted = await prisma.$transaction(async (tx) => {
      const result = await postDepreciationEntriesInTx(tx, {
        entryIds: [body.entryId], assetId: req.params.id as string, actorId: req.user!.userId, now: new Date(),
      });
      const [refused] = result.skipped;
      if (refused) throw new BusinessError(refused.message, refused.code);
      return result.posted[0];
    }, { timeout: 15000 });

    res.json({ success: true, journalEntryId: posted.journalEntryId, entryNumber: posted.entryNumber, journalDate: posted.posting.day });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/depreciate', 'Gagal posting depresiasi.');
  }
});

// POST /:id/depreciation/arrears — catch up months of a closed or missing fiscal year, or from before the
// cut-over date (requires journal.control): one journal per row on the first day of the open period, against retained earnings
// unless `counter` says the expense account. All rows or none. Months without a fiscal year or before the
// cut-over date answer 409 DEPRECIATION_MAY_BE_IN_OPENING until `confirmNotInOpening` is sent.
router.post('/:id/depreciation/arrears', requireCap('journal.control'), async (req: AuthRequest, res) => {
  const body = validateBody(DepreciationArrearsSchema, req.body, res);
  if (!body) return;
  try {
    const assetId = req.params.id as string;
    const posted = await prisma.$transaction(
      (tx) => postDepreciationArrearsInTx(tx, { ...body, assetId, actorId: req.user!.userId, now: new Date() }),
      { timeout: 60_000 },
    );
    return res.json({
      message: `${posted.length} bulan penyusutan disusulkan.`,
      id: assetId,
      posted: posted.length,
      totalAmount: sumMoney(posted.map((p) => p.amount.toString())),
      jeNumbers: posted.map((p) => p.entryNumber),
      items: posted.map(postedItem),
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/depreciation/arrears', 'Gagal menyusulkan penyusutan.');
  }
});

// POST /:id/depreciation/:entryId/cancel — un-post the asset's newest posted depreciation row
// (requires doc.cancel): voids its journal and restores accumulated depreciation and book value.
router.post('/:id/depreciation/:entryId/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction(
      (tx) => cancelDepreciationEntryInTx(
        tx,
        req.params.id as string,
        req.params.entryId as string,
        cancelTrail(req.user!.userId, body.reason),
      ),
      { timeout: 15000 },
    );
    return res.json({ message: 'Posting penyusutan dibatalkan.', ...result });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/depreciation/:entryId/cancel', 'Gagal membatalkan posting penyusutan.');
  }
});

// POST /depreciate-bulk: post every unposted depreciation entry of a month for all Active assets. Rows
// the month rule holds back are reported, not posted, and do not stop the others. A dry run makes the
// same checks and writes nothing.
//
// Body:
//   { month?: 'YYYY-MM' (default: bulan berjalan), dryRun?: boolean }
//
// Response:
//   { posted: N, totalAmount, jeNumbers, skipped: N, items: [...], skippedItems: [{ ..., code, message }] }
router.post('/depreciate-bulk', async (req: AuthRequest, res) => {
  const body = validateBody(BulkDepreciateSchema, req.body, res);
  if (!body) return;
  try {
    // Resolve the WIB business month as a half-open range (default: current month)
    const [yy, mm] = (body.month ?? businessToday().slice(0, 7)).split('-').map(Number);
    if (mm < 1 || mm > 12) return res.status(400).json({ error: "Format month harus 'YYYY-MM'." });
    const period = businessMonthRange(yy, mm);
    const label = `${yy}-${String(mm).padStart(2, '0')}`;

    const due = await prisma.depreciationEntry.findMany({
      where: { periodDate: { gte: period.gte, lt: period.lt }, isPosted: false, fixedAsset: { status: 'Active' } },
      select: { id: true },
    });
    if (due.length === 0) {
      return res.json({
        posted: 0,
        totalAmount: 0,
        jeNumbers: [],
        skipped: 0,
        items: [],
        skippedItems: [],
        message: `Tidak ada jadwal depresiasi belum ter-post di periode ${label}.`,
      });
    }
    const entryIds = due.map((e) => e.id);
    const now = new Date();
    const held = (skipped: SkippedDepreciation[]) => ({
      skipped: skipped.length,
      skippedItems: skipped.map((s) => ({ ...depreciationItem(s), code: s.code, message: s.message })),
    });

    if (body.dryRun) {
      const plan = await prisma.$transaction((tx) => planDepreciation(tx, { entryIds, now, lock: false }), { timeout: 60_000 });
      return res.json({
        posted: 0,
        totalAmount: sumMoney(plan.planned.map((p) => p.amount.toString())),
        jeNumbers: [],
        ...held(plan.skipped),
        dryRun: true,
        items: plan.planned.map(plannedItem),
        ...(plan.skipped.length > 0 ? { message: skippedNote(plan.skipped) } : {}),
      });
    }

    const userId = req.user!.userId;
    const { posted, skipped } = await prisma.$transaction(
      (tx) => postDepreciationEntriesInTx(tx, { entryIds, actorId: userId, now }),
      { timeout: 120_000 },
    );
    const totalAmount = sumMoney(posted.map((p) => p.amount.toString()));
    logger.info({ month: label, posted: posted.length, skipped: skipped.length, totalAmount, userId }, 'Bulk depreciation posted');

    return res.json({
      posted: posted.length,
      totalAmount,
      jeNumbers: posted.map((p) => p.entryNumber),
      ...held(skipped),
      items: posted.map(postedItem),
      message: skipped.length === 0
        ? `Berhasil post ${posted.length} entry depresiasi (${posted.length} jurnal) untuk periode ${label}.`
        : `${posted.length} entry depresiasi periode ${label} diposting. ${skippedNote(skipped)}`,
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/depreciate-bulk', 'Gagal posting depresiasi bulk.');
  }
});

// PUT /:id — edit metadata aset (label only). Lihat UpdateFixedAssetSchema
// untuk daftar field yg dibolehkan. Nominal & akun TIDAK bisa diubah.
router.put('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdateFixedAssetSchema, req.body, res);
  if (!body) return;
  try {
    const id = req.params.id as string;
    const existing = await prisma.fixedAsset.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Aset tidak ditemukan.' });
    // An EAM link on a cancelled registration would block registering that asset again.
    if (existing.status === ASSET_CANCELLED) {
      throw new BusinessError('Pendaftaran aset ini sudah dibatalkan, jadi tidak bisa diubah lagi.', FIXED_ASSET_NOT_ACTIVE);
    }

    const link = await resolveGaAssetLink(prisma, body.gaAssetId, id);
    if (!link.ok) return res.status(link.status).json({ error: link.error });

    const updated = await prisma.fixedAsset.update({
      where: { id, status: { not: ASSET_CANCELLED } },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(link.gaAssetId !== undefined ? { gaAssetId: link.gaAssetId } : {}),
      },
      include: {
        assetAccount: { select: { id: true, accountNumber: true, name: true } },
        depreciationAccount: { select: { id: true, accountNumber: true, name: true } },
        accumulatedDepAccount: { select: { id: true, accountNumber: true, name: true } },
        user: { select: { fullName: true } },
        ...GA_ASSET_LINK_INCLUDE,
      },
    });
    return res.json(updated);
  } catch (error) {
    if (isGaAssetLinkConflict(error)) return res.status(409).json({ error: GA_ASSET_LINK_CONFLICT_MESSAGE });
    return handleRouteError(res, error, 'PUT /fixed-assets/:id error', 'Gagal mengupdate aset.');
  }
});

// POST /import — bulk create dari Import CSV. Validasi schema per-row,
// generate schedule otomatis. Tidak post opening JE — itu manual.
router.post('/import', async (req: AuthRequest, res) => {
  const body = validateBody(BulkCreateAssetSchema, req.body, res);
  if (!body) return;
  try {
    const fiscalYears = await prisma.fiscalYear.findMany({
      orderBy: { startDate: 'desc' },
    });
    if (fiscalYears.length === 0) {
      return res.status(400).json({ error: 'Tidak ada Tahun Buku.' });
    }
    const fallbackFY = fiscalYears[0];

    const result = await prisma.$transaction(async (tx) => {
      const created: { assetNumber: string; name: string }[] = [];
      let scheduleEntries = 0;
      const [assetNumbers] = await reserveDocumentNumbers(tx, [{ prefix: 'FA', date: new Date(), count: body.assets.length }]);

      for (const [index, row] of body.assets.entries()) {
        try {
          const acquisitionDay = acquisitionDayOf(row.acquisitionDate);
          // Resolve FY untuk acquisitionDate, fallback ke FY paling baru
          const fy = fiscalYears.find((f) => {
            const { startDay, endDay } = fiscalYearRange(f);
            return startDay <= acquisitionDay && acquisitionDay <= endDay;
          }) ?? fallbackFY;

          const assetNumber = assetNumbers[index];
          const asset = await createFixedAssetInTx(tx, row, {
            assetNumber, acquisitionDay, fiscalYearId: fy.id, createdBy: req.user!.userId,
          });
          scheduleEntries += asset.scheduleEntries;
          created.push({ assetNumber, name: row.name });
        } catch (error) {
          if (!(error instanceof BusinessError)) throw error;
          throw new BusinessError(`Aset ke-${index + 1} (${row.name}): ${error.message}`, error.code);
        }
      }
      return { created, scheduleEntries };
    }, { timeout: 120_000 });

    logger.info(
      { count: result.created.length, scheduleEntries: result.scheduleEntries, userId: req.user!.userId },
      'Fixed assets imported',
    );
    return res.json({
      success: true,
      count: result.created.length,
      scheduleEntries: result.scheduleEntries,
      created: result.created,
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/import error', 'Gagal import aset.');
  }
});

// POST /confirm-legacy — confirm several LEGACY assets at once (requires journal.control), all or none; an
// error names the row. Body { assets: [{ assetId, ...the fields of /:id/confirm-legacy }] }.
// CONFIRM_LIST_TOO_LARGE when its closedMonths ARREARS add up to more than MAX_LIST_ARREARS months.
router.post('/confirm-legacy', requireCap('journal.control'), async (req: AuthRequest, res) => {
  const body = validateBody(ConfirmLegacyListSchema, req.body, res);
  if (!body) return;
  try {
    const rows = body.assets.map(({ assetId, ...row }) => ({ assetId, input: confirmLegacyInputOf(row) }));
    const items = await prisma.$transaction((tx) => confirmLegacyAssetsInTx(tx, rows, req.user!.userId), { timeout: 120_000 });
    return res.json({ message: `${items.length} aset lama dipastikan.`, count: items.length, items });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/confirm-legacy', 'Gagal memastikan aset lama.');
  }
});

// POST /:id/confirm-legacy — confirm where the cost of a LEGACY asset came from (requires journal.control):
// OPENING (openingAccumulated; remainingMonths only without an unposted month left) or LINK_JOURNAL
// (acquisitionJournalEntryId; closedMonths like POST /). Posts nothing except the arrears asked for with
// closedMonths ARREARS. See services/assets/fixedAssetLegacy.ts.
router.post('/:id/confirm-legacy', requireCap('journal.control'), async (req: AuthRequest, res) => {
  const body = validateBody(ConfirmLegacySchema, req.body, res);
  if (!body) return;
  try {
    const input = confirmLegacyInputOf(body);
    const asset = await prisma.$transaction(
      (tx) => confirmLegacyAssetInTx(tx, req.params.id as string, input, req.user!.userId),
      { timeout: 60_000 },
    );
    return res.json({ message: `Perolehan aset ${asset.assetNumber} dipastikan.`, ...asset });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/confirm-legacy', 'Gagal memastikan aset lama.');
  }
});

// POST /:id/cancel-registration — take a registration back before its first depreciation (requires
// doc.cancel): voids the journal it posted and frees its links. See fixedAssetRegistrationCancel.ts.
router.post('/:id/cancel-registration', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction(
      (tx) => cancelRegistrationInTx(tx, req.params.id as string, cancelTrail(req.user!.userId, body.reason)),
      { timeout: 15_000 },
    );
    return res.json({ message: `Pendaftaran aset ${result.assetNumber} dibatalkan.`, ...result });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/cancel-registration', 'Gagal membatalkan pendaftaran aset.');
  }
});

/** The amounts and the journal of a disposal, as its preview and its result name them. */
const disposalFigures = (plan: Pick<DisposalPlan, 'cost' | 'accumulated' | 'bookValue' | 'proceeds' | 'gainLoss' | 'neverCharged'>) => ({
  acquisitionCost: plan.cost.toNumber(),
  accumulatedDepreciation: plan.accumulated.toNumber(),
  bookValue: plan.bookValue.toNumber(),
  disposalAmount: plan.proceeds.toNumber(),
  /** Positive = gain, negative = loss. */
  gainLoss: plan.gainLoss.toNumber(),
  neverChargedAmount: sumMoney(plan.neverCharged.map((s) => s.amount.toString())),
  skippedItems: plan.neverCharged.map((s) => ({ ...depreciationItem(s), code: s.code, message: s.message })),
});

/** Reminds of the output VAT the disposal does not compute (owner decision #7). */
const DISPOSAL_VAT_WARNING =
  'Nilai jual diisi tanpa PPN dan PPN Keluaran tidak dihitung otomatis. Bila penjualan aset ini terutang PPN (Pasal 16D UU PPN), catat dengan jurnal manual terpisah sebesar PPN di Faktur Pajak: Dr akun hasil pelepasan, Cr PPN Keluaran. Jurnal itu butuh hak Jurnal ke akun kontrol (journal.control).';

// GET /:id/dispose/preview?disposalDate&disposalAmount&proceedsAccountId — what a disposal would post,
// without writing: the journal, the depreciation posted with it (items), the months never charged
// (skippedItems, needsAcknowledge) and warnings. Refuses what the disposal itself would refuse, except a
// field the form may still lack (kind, notes, proceeds account).
router.get('/:id/dispose/preview', async (req, res) => {
  const parsed = DisposalPreviewQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  try {
    const { disposalDate, disposalAmount, proceedsAccountId } = parsed.data;
    const assetId = req.params.id as string;
    if (!(await assetExists(assetId))) return res.status(404).json({ error: 'Aset tidak ditemukan.' });
    const { plan, accounts } = await prisma.$transaction(async (tx) => {
      const planned = await planDisposal(tx, { assetId, disposalDate, proceeds: disposalAmount, proceedsAccountId, now: new Date() }, { lock: false });
      const rows = await tx.account.findMany({
        where: { id: { in: planned.lines.flatMap((l) => l.accountId ?? []) } },
        select: { id: true, accountNumber: true, name: true },
      });
      return { plan: planned, accounts: new Map(rows.map((a) => [a.id, a])) };
    }, { timeout: 15_000 });
    const arrears = neverChargedMessage(plan);
    return res.json({
      ...plan.asset,
      disposalDate,
      ...disposalFigures(plan),
      lines: plan.lines.map((l) => ({
        accountId: l.accountId,
        accountNumber: l.accountId ? accounts.get(l.accountId)?.accountNumber : null,
        accountName: l.accountId ? accounts.get(l.accountId)?.name : null,
        debit: l.debit.toNumber(),
        credit: l.credit.toNumber(),
      })),
      items: plan.planned.map(plannedItem),
      needsAcknowledge: arrears !== null,
      warnings: [...(arrears ? [arrears] : []), ...(plan.proceeds.greaterThan(0) ? [DISPOSAL_VAT_WARNING] : [])],
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /fixed-assets/:id/dispose/preview', 'Gagal memuat pratinjau pelepasan aset.');
  }
});

// POST /:id/dispose — dispose of an asset: posts the depreciation up to the date, then one journal that
// takes the asset off the books (services/assets/fixedAssetDisposal.ts). disposalAmount is without VAT.
// 409 DISPOSAL_HAS_ARREARS until acknowledgeUnposted when months were never charged.
router.post('/:id/dispose', async (req: AuthRequest, res) => {
  const body = validateBody(DisposeSchema, req.body, res);
  if (!body) return;
  try {
    const assetId = req.params.id as string;
    if (!(await assetExists(assetId))) return res.status(404).json({ error: 'Aset tidak ditemukan.' });
    const { disposalAmount, ...input } = body;
    const result = await prisma.$transaction(
      (tx) => disposeFixedAssetInTx(tx, { ...input, assetId, proceeds: disposalAmount, actorId: req.user!.userId, now: new Date() }),
      { timeout: 60_000 },
    );
    return res.json({
      success: true,
      id: assetId,
      journalEntryId: result.journalEntryId,
      entryNumber: result.entryNumber,
      ...disposalFigures(result),
      items: result.posted.map(postedItem),
      warnings: result.proceeds.greaterThan(0) ? [DISPOSAL_VAT_WARNING] : [],
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/dispose', 'Gagal disposisi aset.');
  }
});

// POST /:id/dispose/cancel — take a disposal back (requires doc.cancel): voids its journal, the asset is
// Active again. The depreciation posted with the disposal stays.
router.post('/:id/dispose/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const assetId = req.params.id as string;
    if (!(await assetExists(assetId))) return res.status(404).json({ error: 'Aset tidak ditemukan.' });
    const result = await prisma.$transaction(
      (tx) => cancelDisposalInTx(tx, assetId, cancelTrail(req.user!.userId, body.reason)),
      { timeout: 15_000 },
    );
    return res.json({ message: 'Pelepasan aset dibatalkan. Aset kembali aktif.', ...result });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/:id/dispose/cancel', 'Gagal membatalkan pelepasan aset.');
  }
});

// GET /summary — asset summary by category
router.get('/summary/by-category', async (_req, res) => {
  try {
    const summary = await prisma.$queryRaw<Array<{
      category: string;
      count: bigint;
      total_cost: number;
      total_accumulated: number;
      total_book_value: number;
    }>>`
      SELECT category,
             COUNT(*) as count,
             SUM(acquisition_cost) as total_cost,
             SUM(accumulated_depreciation) as total_accumulated,
             SUM(book_value) as total_book_value
        FROM fixed_assets
       WHERE status = 'Active'
       GROUP BY category
       ORDER BY category
    `;

    res.json(summary.map((s) => ({
      ...s,
      count: Number(s.count),
      total_cost: Number(s.total_cost),
      total_accumulated: Number(s.total_accumulated),
      total_book_value: Number(s.total_book_value),
    })));
  } catch {
    res.status(500).json({ error: 'Gagal mengambil ringkasan aset.' });
  }
});

export default router;
