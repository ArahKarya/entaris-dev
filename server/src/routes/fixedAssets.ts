import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap, requireImportRight, requirePermAndCapWhen } from '../middleware/auth';
import { logger } from '../lib/logger';
import { validateBody } from '../utils/validate';
import { BusinessError, handleRouteError } from '../utils/errors';
import { CancelReasonSchema } from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { sumMoney } from '../utils/moneySum';
import { firstString, parseListPaging, parseSort } from '../utils/listQuery';
import { requestLanguage } from '../middleware/responseLanguage';
import { businessToday, reportRange } from '../utils/businessDate';
import { DEFAULT_LANGUAGE } from '../utils/language';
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
import { acquisitionDayOf } from '../services/assets/fixedAssetCreate';
import { acquisitionInputOf, registerFixedAssetInTx } from '../services/assets/fixedAssetAcquisition';
import { checkFixedAssetImport, importFixedAssetsInTx, importIssueMessage } from '../services/assets/fixedAssetImport';
import {
  BulkDepreciateSchema, CreateFixedAssetSchema, DepreciateSchema, DepreciationArrearsSchema, DisposalPreviewQuerySchema, DisposeSchema, FixedAssetFields, GaAssetIdField, ImportFixedAssetsSchema,
} from '../services/assets/fixedAssetSchemas';
import { ASSET_CANCELLED } from '../services/assets/assetJournalLink';
import {
  CONFIRMATION_SOURCES,
  confirmLegacyAssetInTx,
  confirmLegacyAssetsInTx,
  confirmLegacyInputOf,
} from '../services/assets/fixedAssetLegacy';
import { cancelRegistrationInTx } from '../services/assets/fixedAssetRegistrationCancel';
import {
  dueDepreciationIds,
  planDepreciation,
  postDepreciationArrearsInTx,
  postDepreciationEntriesInTx,
  type DepreciationRow,
  type PostedDepreciation,
  type SkippedDepreciation,
} from '../services/assets/fixedAssetPosting';
import {
  cancelDisposalInTx, DISPOSAL_KINDS, disposeFixedAssetInTx, neverChargedMessage, planDisposal, type DisposalPlan,
} from '../services/assets/fixedAssetDisposal';
import { disposalReport, disposalReportExport, type DisposalReportFilter } from '../services/assets/disposalReport';
import { loadDisposalTaxWarnings } from '../services/assets/disposalWarnings';
import { sendExcel } from '../services/exports/excelFile';
import { fixedAssetExport } from '../services/exports/listExports';
import type { PostingDay } from '../services/ledger/postingDay';

/** 2,000 rows with an opening journal each take over a minute on a slow machine. */
const IMPORT_TIMEOUT_MS = 300_000;

const router = Router();

/** Relations returned by both list modes (same shape as the legacy list). */
const FIXED_ASSET_LIST_INCLUDE = {
  assetAccount: { select: { id: true, accountNumber: true, name: true } },
  depreciationAccount: { select: { id: true, accountNumber: true, name: true } },
  accumulatedDepAccount: { select: { id: true, accountNumber: true, name: true } },
  user: { select: { fullName: true } },
  ...GA_ASSET_LINK_INCLUDE,
} as const;

/** The journal that carries the asset's cost (E8-R4), and the Purchase Invoice it belongs to; null for an asset without one. */
const ACQUISITION_INCLUDE = {
  acquisitionJournalEntry: { select: { id: true, entryNumber: true, date: true, status: true } },
  acquisitionPurchaseInvoice: { select: { id: true, invoiceNumber: true, date: true, status: true } },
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
// Confirming an asset registered before acquisition sources existed; same fields as a registration.
const ConfirmLegacySchema = z.object({
  acquisitionSource: z.enum(CONFIRMATION_SOURCES, { error: 'Pilih cara memastikan aset: OPENING (saldo awal yang sudah ada di buku besar) atau LINK_JOURNAL (tautkan jurnal pembeliannya).' }),
  ...FixedAssetFields.pick({
    openingAccumulated: true, remainingMonths: true, acquisitionJournalEntryId: true, closedMonths: true,
  }).shape,
});

const ConfirmLegacyListSchema = z.object({
  assets: z.array(ConfirmLegacySchema.extend({ assetId: z.string().uuid('assetId harus UUID valid.') }))
    .min(1, 'Pilih minimal satu aset.').max(500, 'Maksimal 500 aset sekaligus.'),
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
  isLandOrBuilding: z.boolean({ error: 'isLandOrBuilding harus true, false atau null.' }).nullable().optional(),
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

// Excel file of every asset matching the filters of the paged register, built here without a row limit (finding 73).
router.get('/export', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const filter = buildFixedAssetWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const sort = parseSort(query.sort, FIXED_ASSET_SORT_FIELDS, DEFAULT_FIXED_ASSET_SORT);
    return await sendExcel(res, prisma, fixedAssetExport(filter.where, fixedAssetOrderBy(sort)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /fixed-assets/export', 'Gagal mengekspor data.');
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

/** Query of the disposal report; without dates the current business year up to today. */
function disposalReportFilter(query: Record<string, unknown>): { ok: true; filter: DisposalReportFilter } | { ok: false; error: string } {
  const today = businessToday();
  const defaults = { start: `${today.slice(0, 4)}-01-01`, end: today };
  const range = reportRange(query, defaults);
  if (!range.ok) return range;
  const kind = DISPOSAL_KINDS.find((k) => k === firstString(query.kind));
  if (firstString(query.kind) && !kind) return { ok: false, error: 'Parameter kind harus SALE, SCRAP atau LOST.' };
  return {
    ok: true,
    filter: { start: range.startDay ?? defaults.start, end: range.endDay ?? defaults.end, category: firstString(query.category) || undefined, kind },
  };
}

// GET /disposals?startDate&endDate&category&kind — gain and loss of the disposals journalled in the period, with
// the reconciliation to the gain/loss account (services/assets/disposalReport.ts).
router.get('/disposals', async (req, res) => {
  const parsed = disposalReportFilter(req.query);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  try {
    return res.json(await prisma.$transaction(
      (tx) => disposalReport(tx, parsed.filter), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    ));
  } catch (error) {
    return handleRouteError(res, error, 'GET /fixed-assets/disposals', 'Gagal memuat laporan pelepasan aset.');
  }
});

// GET /disposals/export — the same report as an Excel file.
router.get('/disposals/export', async (req, res) => {
  const parsed = disposalReportFilter(req.query);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  try {
    return await sendExcel(res, prisma, disposalReportExport(parsed.filter, requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    return handleRouteError(res, error, 'GET /fixed-assets/disposals/export', 'Gagal mengekspor data.');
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
        ...ACQUISITION_INCLUDE,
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
// (acquisitionJournalEntryId), LINK_PI at a Purchase Invoice with a line on the asset account
// (acquisitionPurchaseInvoiceId), OPENING registers one owned before the cut-over date. 409 until the caller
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
          ...ACQUISITION_INCLUDE,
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
    const label = body.month ?? businessToday().slice(0, 7);
    const entryIds = await dueDepreciationIds(prisma, label);
    if (entryIds.length === 0) {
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
        ...(body.isLandOrBuilding !== undefined ? { isLandOrBuilding: body.isLandOrBuilding } : {}),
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
    return handleRouteError(res, error, 'PUT /fixed-assets/:id error', 'Gagal mengubah aset.');
  }
});

// POST /import: register the assets of a file, all or none, each under the rules of POST /. The
// acquisition source holds for the whole file. A file of opening balances is stored only when its totals equal
// the ledger (alreadyInGl) or controlTotals on every account: IMPORT_TOTAL_MISMATCH, without a way around it.
// Errors name the row. Only a super-admin imports, who also holds journal.control for ARREARS rows.
// See services/assets/fixedAssetImport.ts.
router.post('/import', requireImportRight, async (req: AuthRequest, res) => {
  const body = validateBody(ImportFixedAssetsSchema, req.body, res, (issue) => importIssueMessage(issue, req.body));
  if (!body) return;
  try {
    const userId = req.user!.userId;
    const registered = await prisma.$transaction((tx) => importFixedAssetsInTx(tx, body, userId), { timeout: IMPORT_TIMEOUT_MS });
    const scheduleEntries = registered.reduce((sum, a) => sum + a.scheduleEntries, 0);
    logger.info({ count: registered.length, scheduleEntries, acquisitionSource: body.acquisitionSource, userId }, 'Fixed assets imported');
    return res.json({
      success: true,
      count: registered.length,
      scheduleEntries,
      created: registered.map(({ id, assetNumber, journalEntryId }, i) => ({ id, assetNumber, name: body.assets[i].name, journalEntryId })),
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/import error', 'Gagal mengimpor aset.');
  }
});

// POST /import/check: the preview of POST /import with the same body and right. Stores nothing. Answers the
// totals per account (ledger on the opening day, registered, in the file, difference), the other asset accounts
// with an unregistered balance, the months left it worked out and the rows that look registered already.
// `ready` = the import would be stored. A row the import refuses is refused here too, naming the row.
router.post('/import/check', requireImportRight, async (req: AuthRequest, res) => {
  const body = validateBody(ImportFixedAssetsSchema, req.body, res, (issue) => importIssueMessage(issue, req.body));
  if (!body) return;
  try {
    return res.json(await prisma.$transaction((tx) => checkFixedAssetImport(tx, body), { timeout: IMPORT_TIMEOUT_MS }));
  } catch (error) {
    return handleRouteError(res, error, 'POST /fixed-assets/import/check error', 'Gagal memeriksa berkas impor aset.');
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
    const { plan, accounts, taxWarnings } = await prisma.$transaction(async (tx) => {
      const planned = await planDisposal(tx, { assetId, disposalDate, proceeds: disposalAmount, proceedsAccountId, now: new Date() }, { lock: false });
      const rows = await tx.account.findMany({
        where: { id: { in: planned.lines.flatMap((l) => l.accountId ?? []) } },
        select: { id: true, accountNumber: true, name: true },
      });
      return {
        plan: planned,
        accounts: new Map(rows.map((a) => [a.id, a])),
        taxWarnings: await loadDisposalTaxWarnings(tx, { assetId, day: disposalDate, proceeds: planned.proceeds }),
      };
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
      warnings: [...(arrears ? [arrears] : []), ...taxWarnings],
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
    const { result, warnings } = await prisma.$transaction(async (tx) => {
      const disposed = await disposeFixedAssetInTx(tx, { ...input, assetId, proceeds: disposalAmount, actorId: req.user!.userId, now: new Date() });
      return {
        result: disposed,
        warnings: await loadDisposalTaxWarnings(tx, { assetId, day: input.disposalDate, proceeds: disposed.proceeds }),
      };
    }, { timeout: 60_000 });
    return res.json({
      success: true,
      id: assetId,
      journalEntryId: result.journalEntryId,
      entryNumber: result.entryNumber,
      ...disposalFigures(result),
      items: result.posted.map(postedItem),
      warnings,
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
