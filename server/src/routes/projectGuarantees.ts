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
  createGuaranteeInTx, recomputeGuaranteeStatusInTx, settleGuaranteeInTx, sumSettled,
} from '../services/guarantees/guaranteePosting';
import { registerExistingGuaranteeInTx } from '../services/guarantees/guaranteeOpening';
import { guaranteeHoldingAccount, type GuaranteeStanding } from '../services/guarantees/guaranteeAsOf';
import { loadGuaranteesAsOf, parseGuaranteeAsOf, summarizeGuaranteesAsOf } from '../services/guarantees/guaranteeListAsOf';
import { hasCap } from '../services/permissionService';
import { holdRemaps } from '../services/systemAccountRemap';
import { logger } from '../lib/logger';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildProjectGuaranteeWhere,
  DEFAULT_PROJECT_GUARANTEE_SORT,
  dueBoundaries,
  guaranteeFigures,
  pageGuarantees,
  PROJECT_GUARANTEE_SORT_FIELDS,
  summarizeProjectGuarantees,
  toGuaranteeLightRow,
} from '../services/projectGuaranteeList';

const router = Router();

const GUARANTEE_LIST_INCLUDE = {
  party: { select: { id: true, name: true } },
  settlements: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.ProjectGuaranteeInclude;

type GuaranteeWithSettlements = Prisma.ProjectGuaranteeGetPayload<{ include: typeof GUARANTEE_LIST_INCLUDE }>;

/** Account names (plain-scalar FKs) for the guarantees and their settlements (and `more` ids), in one query. */
async function loadAccountMap(guarantees: GuaranteeWithSettlements[], more: readonly (string | null)[] = []) {
  const accountIds = [
    ...new Set(
      guarantees.flatMap((g) => [
        g.accountId,
        ...g.settlements.flatMap((s) => [s.returnAccountId, s.forfeitAccountId]),
      ]).concat(more).filter((id): id is string => !!id),
    ),
  ];
  const accounts = await prisma.account.findMany({
    where: { id: { in: accountIds } },
    select: { id: true, accountNumber: true, name: true },
  });
  return new Map(accounts.map((a) => [a.id, a]));
}

type AccountMap = Awaited<ReturnType<typeof loadAccountMap>>;

/** Row shape returned by both list modes: the guarantee + account names + computed figures. */
function enrichGuarantee(g: GuaranteeWithSettlements, accountMap: AccountMap) {
  return {
    ...g,
    account: g.accountId ? accountMap.get(g.accountId) ?? null : null,
    settlements: g.settlements.map((s) => ({
      ...s,
      returnAccount: s.returnAccountId ? accountMap.get(s.returnAccountId) ?? null : null,
      forfeitAccount: s.forfeitAccountId ? accountMap.get(s.forfeitAccountId) ?? null : null,
    })),
    ...guaranteeFigures(g.amount, g.status, g.settlements),
  };
}

/**
 * The row as it stood on the as-of day: figures and settlements of that day, `statusAsOf` beside the
 * stored `status`, and the account that held the remainder.
 */
function enrichAsOf(g: GuaranteeWithSettlements, accountMap: AccountMap, standing: GuaranteeStanding) {
  const row = enrichGuarantee(g, accountMap);
  return {
    ...row,
    settlements: row.settlements.filter((s) => standing.settlementIds.has(s.id)),
    totalReturned: standing.returned.toNumber(),
    totalForfeited: standing.forfeited.toNumber(),
    outstanding: standing.outstanding.toNumber(),
    statusAsOf: standing.status,
    guaranteeAccount: standing.holdingAccountId ? accountMap.get(standing.holdingAccountId) ?? null : null,
    comparedToGl: standing.comparedToGl,
  };
}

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
    const accountMap = await loadAccountMap(guarantees);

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

/** Light projection for paging / summary (see services/projectGuaranteeList). */
async function loadGuaranteeLightRows(where: Prisma.ProjectGuaranteeWhereInput, now: Date) {
  const rows = await prisma.projectGuarantee.findMany({
    where,
    select: {
      id: true,
      guaranteeNumber: true,
      date: true,
      expectedReturnDate: true,
      status: true,
      amount: true,
      projectName: true,
      party: { select: { name: true } },
      settlements: { select: { returnAmount: true, forfeitAmount: true, isCancelled: true } },
    },
  });
  const bounds = dueBoundaries(now);
  return rows.map((r) => toGuaranteeLightRow(r, bounds));
}

async function listGuaranteesPaged(query: Record<string, unknown>, res: Response) {
  const now = new Date();
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 200 });
  const filter = buildProjectGuaranteeWhere(query, now);
  if (!filter.ok) return res.status(400).json({ error: filter.error });
  const sort = parseSort(query.sort, PROJECT_GUARANTEE_SORT_FIELDS, DEFAULT_PROJECT_GUARANTEE_SORT);

  const light = await loadGuaranteeLightRows(filter.where, now);
  const { ids, total } = pageGuarantees(light, { sort, skip, limit });
  const dueById = new Map(light.map((r) => [r.id, r.dueState]));

  const rows = ids.length
    ? await prisma.projectGuarantee.findMany({ where: { id: { in: ids } }, include: GUARANTEE_LIST_INCLUDE })
    : [];
  const accountMap = await loadAccountMap(rows);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const data = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ ...enrichGuarantee(row, accountMap), dueState: dueById.get(id) ?? null }] : [];
  });

  return res.json({ data, total, page, limit });
}

async function listGuaranteesAsOf(query: Record<string, unknown>, asOf: string, res: Response) {
  const loaded = await loadGuaranteesAsOf(prisma, query, asOf);
  if (!loaded.ok) return res.status(400).json({ error: loaded.error });
  const { rows: light, standings } = loaded.view;
  const paged = query.page !== undefined;
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 200 });
  const sort = parseSort(query.sort, PROJECT_GUARANTEE_SORT_FIELDS, DEFAULT_PROJECT_GUARANTEE_SORT);
  const { ids, total } = pageGuarantees(light, paged ? { sort, skip, limit } : { sort, skip: 0, limit: light.length });
  const dueById = new Map(light.map((r) => [r.id, r.dueState]));

  const rows = await prisma.projectGuarantee.findMany({ where: { id: { in: ids } }, include: GUARANTEE_LIST_INCLUDE });
  const accountMap = await loadAccountMap(rows, ids.map((id) => standings.get(id)?.holdingAccountId ?? null));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const data = ids.flatMap((id) => {
    const row = byId.get(id);
    const standing = standings.get(id);
    return row && standing ? [{ ...enrichAsOf(row, accountMap, standing), dueState: dueById.get(id) ?? null }] : [];
  });
  return res.json(paged
    ? { data, total, page, limit, asOf }
    : { data, summary: await summarizeGuaranteesAsOf(prisma, loaded.view), asOf });
}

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
    return res.json(summarizeProjectGuarantees(await loadGuaranteeLightRows(filter.where, now)));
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
    return handleRouteError(res, error, 'POST /project-guarantees/:id/settle', 'Gagal menyimpan settlement uang jaminan.');
  }
});

// PATCH /api/project-guarantees/:id/cancel — batalkan setoran (belum ada settlement)
router.patch('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  const trail = cancelTrail(req.user!.userId, body.reason);
  try {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const guaranteeId = req.params.id as string;
      // cancelledAt has to order the void and a role move: the register reads what the move took along.
      await holdRemaps(tx);
      await tx.$queryRaw`SELECT id FROM project_guarantees WHERE id = ${guaranteeId} FOR UPDATE`;

      const guarantee = await tx.projectGuarantee.findUnique({
        where: { id: guaranteeId },
        include: { settlements: { where: { isCancelled: false } } },
      });
      if (!guarantee) throw new BusinessError('Uang jaminan tidak ditemukan.');
      if (guarantee.status === 'Dibatalkan') throw new BusinessError('Uang jaminan sudah dibatalkan.');
      await claimCancel(tx.projectGuarantee, guaranteeId, { status: 'Dibatalkan', cancelledAt: new Date(), ...trail });
      if (guarantee.settlements.length > 0) {
        throw new BusinessError('Sudah ada settlement aktif. Batalkan settlement terlebih dahulu.');
      }
      // Without a journal only the register changes: the year must be open, the monthly lock does not apply.
      await assertPeriodOpen(tx, { fiscalYearId: guarantee.fiscalYearId, date: guarantee.date }, 'uang jaminan', { ignoreLock: guarantee.isOpening });

      if (guarantee.journalEntryId) {
        await voidJournalByIdInTx(tx, guarantee.journalEntryId, 'uang jaminan', trail);
      }
    });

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
      if (!settlement) throw new BusinessError('Settlement tidak ditemukan.');
      if (settlement.isCancelled) throw new BusinessError('Settlement sudah dibatalkan.');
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

    return res.json({ message: 'Settlement dibatalkan.' });
  } catch (error) {
    return handleRouteError(res, error, 'POST /project-guarantees/settlements/:id/cancel', 'Gagal membatalkan settlement.');
  }
});

export default router;
