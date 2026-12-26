// Uang Jaminan Proyek (Project Guarantee).
// Setoran jaminan (tender/pelaksanaan/pemeliharaan) ke pemberi proyek;
// dikembalikan / dipotong penalti / hangus via settlements (bisa parsial,
// berulang sampai sisa habis).
//
// Posting (jurnal setor dan settlement, aturan tanggal, jumlah, pembulatan, status):
// services/guarantees/guaranteePosting.ts. Jaminan lama tanpa jurnal: guaranteeOpening.ts; register per
// tanggal: guaranteeAsOf.ts. Batal: soft-cancel lewat voidJournalByIdInTx, ditolak bila
// tahun buku sudah ditutup. Mount dgn requirePerm('project_guarantee').

import { Router, type Response } from 'express';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CancelReasonSchema, CreateProjectGuaranteeSchema, SettleProjectGuaranteeSchema } from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { voidJournalByIdInTx } from '../utils/journalCancel';
import { cancelTrail, claimCancel } from '../utils/cancelClaim';
import { assertPeriodOpen } from '../utils/periodGuard';
import {
  cancelGuaranteeInTx, createGuaranteeInTx, recomputeGuaranteeStatusInTx, settleGuaranteeInTx, sumSettled,
} from '../services/guarantees/guaranteePosting';
import { registerExistingGuaranteeInTx } from '../services/guarantees/guaranteeOpening';
import { guaranteeHoldingAccount } from '../services/guarantees/guaranteeAsOf';
import { loadGuaranteesAsOf, parseGuaranteeAsOf, summarizeGuaranteesAsOf } from '../services/guarantees/guaranteeListAsOf';
import { hasCap } from '../services/permissionService';
import { holdRemaps } from '../services/systemAccountRemap';
import { logger } from '../lib/logger';
import { parseListPaging } from '../utils/listQuery';
import { DEFAULT_LANGUAGE } from '../utils/language';
import { requestLanguage } from '../middleware/responseLanguage';
import { sendExcel } from '../services/exports/excelFile';
import { guaranteeExport } from '../services/exports/guaranteeExport';
import {
  enrichGuarantee, findGuarantees, findGuaranteesAsOf, GUARANTEE_LIST_INCLUDE, loadAccountMap, loadGuaranteeLightRows,
} from '../services/guarantees/guaranteeRows';
import { buildProjectGuaranteeWhere, summarizeProjectGuarantees } from '../services/projectGuaranteeList';

const router = Router();

// GET /api/project-guarantees — list uang jaminan.
//
// Two modes (backward compatible):
//  • without `page` (legacy — AIRA tool pg_list and other callers): every
//    guarantee, raw filters `partyId`, `status`, `guaranteeType`, ordered by
//    date desc, response `{ data, summary }` exactly as before.
//  • with `page` (list page): `page`, `limit` (≤200), `status` (Disetor |
//    Selesai | Dibatalkan), `due` (overdue | dueSoon), `partyId`,
//    `guaranteeType`, `startDate`/`endDate` (YYYY-MM-DD), `search`, `sort`
//    (e.g. "-outstanding") → `{ data, total, page, limit }`; each row also
//    carries `dueState`. Invalid filters → 400.
//
// `asOf` (YYYY-MM-DD), either mode: the guarantees as they stood at the end of that day, by journal
// date. `status`/`due` then filter on that day, cancelled guarantees are left out, and rows carry
// `statusAsOf`, `guaranteeAccount` (the account holding the remainder) and `comparedToGl` (false: a
// guarantee registered without a journal, before the ledger carries it).
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const at = parseGuaranteeAsOf(query);
    if (!at.ok) return res.status(400).json({ error: at.error });
    if (at.asOf !== null) return await listGuaranteesAsOf(query, at.asOf, res);
    if (query.page !== undefined) return await listGuaranteesPaged(query, res);

    const { partyId, status, guaranteeType } = req.query;

    const where: Prisma.ProjectGuaranteeWhereInput = {};
    if (partyId) where.partyId = partyId as string;
    if (status) where.status = status as string;
    if (guaranteeType) where.guaranteeType = guaranteeType as string;

    const guarantees = await prisma.projectGuarantee.findMany({
      where,
      include: GUARANTEE_LIST_INCLUDE,
      orderBy: { date: 'desc' },
    });
    const accountMap = await loadAccountMap(prisma, guarantees);

    let totalActive = new Decimal(0);
    let totalReturnedAll = new Decimal(0);
    let totalForfeitedAll = new Decimal(0);
    let totalOutstanding = new Decimal(0);

    const data = guarantees.map((g) => {
      const row = enrichGuarantee(g, accountMap);
      if (g.status !== 'Dibatalkan') {
        totalActive = totalActive.plus(new Decimal(g.amount.toString()));
        totalReturnedAll = totalReturnedAll.plus(row.totalReturned);
        totalForfeitedAll = totalForfeitedAll.plus(row.totalForfeited);
        totalOutstanding = totalOutstanding.plus(row.outstanding);
      }
      return row;
    });

    return res.json({
      data,
      summary: {
        totalDeposited: totalActive.toNumber(),
        totalReturned: totalReturnedAll.toNumber(),
        totalForfeited: totalForfeitedAll.toNumber(),
        totalOutstanding: totalOutstanding.toNumber(),
        activeCount: guarantees.filter((g) => g.status === 'Disetor').length,
      },
    });
  } catch (error) {
    logger.error({ error }, 'GET /project-guarantees error');
    return res.status(500).json({ error: 'Gagal mengambil data uang jaminan.' });
  }
});

async function listGuaranteesPaged(query: Record<string, unknown>, res: Response) {
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 200 });
  const found = await findGuarantees(prisma, query, new Date());
  if (!found.ok) return res.status(400).json({ error: found.error });
  return res.json({ data: await found.load(found.ids.slice(skip, skip + limit)), total: found.ids.length, page, limit });
}

async function listGuaranteesAsOf(query: Record<string, unknown>, asOf: string, res: Response) {
  const found = await findGuaranteesAsOf(prisma, query, asOf);
  if (!found.ok) return res.status(400).json({ error: found.error });
  if (query.page === undefined) {
    return res.json({ data: await found.load(found.ids), summary: await summarizeGuaranteesAsOf(prisma, found.view), asOf });
  }
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 200 });
  return res.json({ data: await found.load(found.ids.slice(skip, skip + limit)), total: found.ids.length, page, limit, asOf });
}

// Excel file of every row matching the filters of the list, `asOf` included, built here without a row limit (finding 73).
router.get('/export', async (req, res) => {
  try {
    return await sendExcel(res, prisma, guaranteeExport(req.query as Record<string, unknown>, requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    return handleRouteError(res, error, 'GET /project-guarantees/export', 'Gagal mengekspor data.');
  }
});

// GET /api/project-guarantees/summary — KPI totals for the same filters as the
// paged list; with `asOf` also the balance per account holding it. Declared before '/:id'; same module
// gate (requirePerm at mount).
router.get('/summary', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const at = parseGuaranteeAsOf(query);
    if (!at.ok) return res.status(400).json({ error: at.error });
    if (at.asOf !== null) {
      const loaded = await loadGuaranteesAsOf(prisma, query, at.asOf);
      if (!loaded.ok) return res.status(400).json({ error: loaded.error });
      return res.json(await summarizeGuaranteesAsOf(prisma, loaded.view));
    }
    const now = new Date();
    const filter = buildProjectGuaranteeWhere(query, now);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    return res.json(summarizeProjectGuarantees(await loadGuaranteeLightRows(prisma, filter.where, now)));
  } catch (error) {
    logger.error({ error }, 'GET /project-guarantees/summary error');
    return res.status(500).json({ error: 'Gagal menghitung ringkasan uang jaminan.' });
  }
});

// GET /api/project-guarantees/:id — detail + settlements + the account holding the balance now
router.get('/:id', async (req, res) => {
  try {
    const guarantee = await prisma.projectGuarantee.findUnique({
      where: { id: req.params.id as string },
      include: {
        party: { select: { id: true, name: true } },
        settlements: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!guarantee) return res.status(404).json({ error: 'Uang jaminan tidak ditemukan.' });

    const active = guarantee.settlements.filter((s) => !s.isCancelled);
    const outstanding = new Decimal(guarantee.amount.toString()).minus(sumSettled(active));
    const holdingAccountId = await guaranteeHoldingAccount(prisma, guarantee);
    const guaranteeAccount = holdingAccountId
      ? await prisma.account.findUnique({ where: { id: holdingAccountId }, select: { id: true, accountNumber: true, name: true } })
      : null;
    return res.json({ ...guarantee, outstanding: outstanding.toNumber(), guaranteeAccount });
  } catch (error) {
    logger.error({ error }, 'GET /project-guarantees/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail uang jaminan.' });
  }
});

// POST /api/project-guarantees — setor jaminan + JV. `registerOnly`: jaminan dari sebelum cut-over yang
// sudah ada di buku besar, didaftarkan tanpa jurnal oleh pemegang journal.control.
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateProjectGuaranteeSchema, req.body, res);
  if (!body) return;

  try {
    const { registerOnly, ...input } = body;
    if (registerOnly && !(await hasCap(req.user!.role, 'journal.control'))) {
      throw new BusinessError('Mendaftarkan jaminan yang sudah ada di buku besar butuh hak Jurnal ke akun kontrol (journal.control).', undefined, 403);
    }
    const result = await prisma.$transaction((tx: Prisma.TransactionClient) => (registerOnly
      ? registerExistingGuaranteeInTx(tx, input, req.user!.userId)
      : createGuaranteeInTx(tx, input, req.user!.userId)));
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /project-guarantees', 'Gagal menyimpan uang jaminan.');
  }
});

// POST /api/project-guarantees/:id/settle — kembalikan dan/atau hangus (parsial OK)
router.post('/:id/settle', async (req: AuthRequest, res) => {
  const body = validateBody(SettleProjectGuaranteeSchema, req.body, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      settleGuaranteeInTx(tx, req.params.id as string, body, req.user!.userId));
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /project-guarantees/:id/settle', 'Gagal menyimpan penyelesaian uang jaminan.');
  }
});

// PATCH /api/project-guarantees/:id/cancel — batalkan setoran (belum ada settlement)
router.patch('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  const trail = cancelTrail(req.user!.userId, body.reason);
  try {
    await prisma.$transaction((tx: Prisma.TransactionClient) => cancelGuaranteeInTx(tx, req.params.id as string, trail));

    return res.json({ message: 'Uang jaminan dibatalkan.' });
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /project-guarantees/:id/cancel', 'Gagal membatalkan uang jaminan.');
  }
});

// POST /api/project-guarantees/settlements/:id/cancel — batalkan satu settlement
router.post('/settlements/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  const trail = cancelTrail(req.user!.userId, body.reason);
  try {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const settlementId = req.params.id as string;
      await holdRemaps(tx);
      // Row lock: a second concurrent cancel waits here, then sees isCancelled.
      await tx.$queryRaw`SELECT id FROM project_guarantee_settlements WHERE id = ${settlementId} FOR UPDATE`;
      const settlement = await tx.projectGuaranteeSettlement.findUnique({
        where: { id: settlementId },
      });
      if (!settlement) throw new BusinessError('Penyelesaian tidak ditemukan.');
      if (settlement.isCancelled) throw new BusinessError('Penyelesaian sudah dibatalkan.');
      await claimCancel(tx.projectGuaranteeSettlement, settlementId, { isCancelled: true, cancelledAt: new Date(), ...trail });

      await tx.$queryRaw`SELECT id FROM project_guarantees WHERE id = ${settlement.guaranteeId} FOR UPDATE`;
      const guarantee = await tx.projectGuarantee.findUnique({
        where: { id: settlement.guaranteeId },
      });
      if (!guarantee) throw new BusinessError('Uang jaminan tidak ditemukan.');
      if (guarantee.status === 'Dibatalkan') throw new BusinessError('Uang jaminan induk sudah dibatalkan.');

      // A settlement has no fiscal year of its own: its journal's year decides (voidJournalByIdInTx),
      // or its date when it has no journal.
      if (settlement.journalEntryId) {
        await voidJournalByIdInTx(tx, settlement.journalEntryId, 'uang jaminan', trail);
      } else {
        await assertPeriodOpen(tx, { date: settlement.date }, 'uang jaminan');
      }

      await recomputeGuaranteeStatusInTx(tx, guarantee.id);
    });

    return res.json({ message: 'Penyelesaian dibatalkan.' });
  } catch (error) {
    return handleRouteError(res, error, 'POST /project-guarantees/settlements/:id/cancel', 'Gagal membatalkan penyelesaian.');
  }
});

export default router;
