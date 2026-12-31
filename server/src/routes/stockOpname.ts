import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CreateStockOpnameSchema } from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { assertPeriodsOpen } from '../utils/periodGuard';
import { businessToday, parseDateParam } from '../utils/businessDate';
import { cancelTrail, claimCancel } from '../utils/cancelClaim';
import { cancelJournalsInTx, findDocumentJournals } from '../services/ledger/cancelJournals';
import { logger } from '../lib/logger';
import type { Prisma } from '@prisma/client';
import { assertStockAvailable, lockInventoryRows } from '../services/inventory/stockLocks';
import { reverseDocumentMovements } from '../services/inventory/inventoryLedger';
import { postReversalValueJournals } from '../services/inventory/reversalValueJournal';
import { qtyAsOf } from '../services/inventory/stockAsOf';
import { firstString, parseListPaging, parseSort } from '../utils/listQuery';
import { INBOUND_TYPES } from '../services/stockMovementList';
import {
  buildStockOpnameWhere,
  DEFAULT_STOCK_OPNAME_SORT,
  OPNAME_REFERENCE_TYPE,
  OPNAME_REVALUATION_LINE,
  mergeOpnameWarehouses,
  opnameWarehouses,
  STOCK_OPNAME_SORT_FIELDS,
  stockOpnameOrderBy,
  summarizeOpnameLines,
  EMPTY_OPNAME_VARIANCE,
} from '../services/stockOpnameList';
import { OpnameStockChangedError, submitOpnameInTx } from '../services/inventory/opnameSubmit';
import { itemsOfOwner, OWNER_PARTY } from '../services/inventory/opnameOwner';
import { opnameRevaluations, opnameSummary } from '../services/inventory/opnameSummary';
import { opnameQueued, queueOpnameInTx } from '../services/inventory/opnameApproval';
import { OpnameReasonRequiredError } from '../services/inventory/opnameLimit';
import { needsApproval } from '../services/approvalGate';
import stockOpnameDraftsRouter from './stockOpnameDrafts';
import stockOpnameLimitsRouter from './stockOpnameLimits';

export { OPNAME_LATER_COUNT_EXISTS, OPNAME_STOCK_CHANGED } from '../services/inventory/opnameSubmit';

type Tx = Prisma.TransactionClient;

/**
 * Error code (409): the stock count journaled a revaluation before the value ledger (no Revaluation
 * row records it), so cancelling it cannot take that value back; the accountant corrects it by a
 * journal.
 */
export const OPNAME_LEGACY_REVALUATION = 'OPNAME_LEGACY_REVALUATION';

const UUID_RE =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Refuses the cancel of a count whose journal has a revaluation line but which owns no Revaluation
 * row: the value went into the average directly before the value ledger, so there is no row to
 * take back and voiding the journal alone would leave book ≠ GL.
 */
async function assertNoLegacyRevaluation(tx: Tx, opname: { id: string; opnameNumber: string }): Promise<void> {
  const journals = await findDocumentJournals(tx, `JV-${opname.opnameNumber}`);
  if (!journals.some((j) => j.items.some((line) => line.description?.startsWith(OPNAME_REVALUATION_LINE)))) return;
  const rows = await tx.stockMovement.count({
    where: { referenceType: OPNAME_REFERENCE_TYPE, referenceId: opname.id, movementType: 'Revaluation' },
  });
  if (rows > 0) return;
  throw new BusinessError(
    `Stok opname ${opname.opnameNumber} berisi revaluasi nilai dari sebelum buku nilai persediaan, jadi tidak dapat dibatalkan otomatis. `
      + 'Minta akuntan membuat jurnal koreksi.',
    OPNAME_LEGACY_REVALUATION,
    409,
  );
}

const router = Router();

// Count drafts, before '/:id' so the path is not taken as an id.
router.use('/drafts', stockOpnameDraftsRouter);
router.use(stockOpnameLimitsRouter);

// GET /api/stock-opname — List sessions
// Query: page, limit (default 20, ≤100), status, warehouseId, startDate,
// endDate (YYYY-MM-DD), search (number / notes / creator), sort (e.g. "-date").
// → { data, total, page, limit }; each row carries totalVariance (gross Σ |value|) + itemsWithDiff
// and the split of E3-R14: surplusValue, deficitValue, revaluationValue, netValue.
// Rows also carry `warehouses` when `page` is sent (list kit); without `page`
// and `sort` the rows keep the legacy order and fields (plus the value split above).
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 20, maxLimit: 100 });

    const warehouseId = firstString(query.warehouseId);
    const warehouseOpnameIds = warehouseId
      ? (
          await prisma.stockMovement.findMany({
            where: { referenceType: OPNAME_REFERENCE_TYPE, warehouseId, referenceId: { not: null } },
            select: { referenceId: true },
            distinct: ['referenceId'],
          })
        ).map((m) => m.referenceId as string)
      : undefined;

    const filter = buildStockOpnameWhere(query, { warehouseOpnameIds });
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    // No `sort` → legacy order (date desc) so old callers see the same rows.
    const orderBy = firstString(query.sort)
      ? stockOpnameOrderBy(parseSort(query.sort, STOCK_OPNAME_SORT_FIELDS, DEFAULT_STOCK_OPNAME_SORT))
      : [{ date: 'desc' as const }, { opnameNumber: 'desc' as const }]; // the number keeps pages stable within a day

    const [data, total] = await Promise.all([
      prisma.stockOpname.findMany({
        where,
        include: {
          createdBy: { select: { fullName: true } },
          warehouse: { select: { id: true, code: true, name: true } },
          ownerParty: OWNER_PARTY,
          _count: { select: { items: true } },
        },
        orderBy,
        skip,
        take,
      }),
      prisma.stockOpname.count({ where }),
    ]);

    const ids = data.map((so) => so.id);
    const withWarehouses = query.page !== undefined;
    const [lines, movements] = await Promise.all([
      ids.length > 0
        ? prisma.stockOpnameItem.findMany({
            where: { stockOpnameId: { in: ids } },
            select: { stockOpnameId: true, difference: true, totalValue: true },
          })
        : [],
      withWarehouses && ids.length > 0
        ? prisma.stockMovement.findMany({
            where: { referenceType: OPNAME_REFERENCE_TYPE, referenceId: { in: ids } },
            select: { referenceId: true, warehouse: { select: { id: true, code: true, name: true } } },
            orderBy: { createdAt: 'asc' },
          })
        : [],
    ]);
    const variance = summarizeOpnameLines(lines, await opnameRevaluations(prisma, data));
    const warehousesById = opnameWarehouses(movements);

    const result = data.map((so) => {
      const row = { ...so, ...(variance.get(so.id) ?? EMPTY_OPNAME_VARIANCE) };
      return withWarehouses
        ? { ...row, warehouses: mergeOpnameWarehouses(so.warehouse, warehousesById.get(so.id) ?? []) }
        : row;
    });

    return res.json({ data: result, total, page, limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /stock-opname error');
    return res.status(500).json({ error: 'Gagal mengambil data stok opname.' });
  }
});

// GET /api/stock-opname/system-stock?warehouseId&date&ownerPartyId — the form's "stok sistem per tanggal"
// (E3-R11): each active item's stock in the warehouse as of the end of `date` (default today, WIB),
// plus inactive items still holding stock then: our own, or with ownerPartyId the goods of that
// Customer held on consignment. The form sends it back as expectedSystemStock.
// → { warehouseId, date, ownerPartyId, items: [{ itemId, code, name, unit, systemStock }] } by item code.
// Defined before '/:id' so the path is not taken as an id.
router.get('/system-stock', async (req, res) => {
  try {
    const warehouseId = firstString((req.query as Record<string, unknown>).warehouseId);
    if (!warehouseId || !UUID_RE.test(warehouseId)) return res.status(400).json({ error: 'Gudang opname wajib dipilih.' });
    const day = parseDateParam(req.query.date);
    if (day === null) return res.status(400).json({ error: 'Parameter date tidak valid.' });
    const ownerPartyId = firstString(req.query.ownerPartyId) ?? null;
    if (ownerPartyId && !UUID_RE.test(ownerPartyId)) return res.status(400).json({ error: 'Customer pemilik titipan tidak valid.' });
    const warehouse = await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true } });
    if (!warehouse) return res.status(400).json({ error: 'Gudang opname tidak ditemukan.' });
    const date = day ?? businessToday();

    const items = await prisma.inventoryItem.findMany({
      where: itemsOfOwner(ownerPartyId),
      select: { id: true, code: true, name: true, unit: true, isActive: true },
      orderBy: { code: 'asc' },
    });
    const stock = await qtyAsOf(prisma, { warehouseId, itemIds: items.map((i) => i.id), day: date });
    const rows = items
      .map((i) => ({ itemId: i.id, code: i.code, name: i.name, unit: i.unit, isActive: i.isActive, systemStock: stock.get(i.id)!.toNumber() }))
      .filter((r) => r.isActive || r.systemStock !== 0)
      .map(({ isActive: _isActive, ...r }) => r);
    return res.json({ warehouseId, date, ownerPartyId, items: rows });
  } catch (error) {
    return handleRouteError(res, error, 'GET /stock-opname/system-stock', 'Gagal mengambil stok sistem per tanggal.');
  }
});

// GET /api/stock-opname/:id — Get detail, plus `summary` (E3-R14): surplus, deficit, revaluation
// and net value, and for a Submitted count the net of its journal on the inventory accounts and
// the difference to it (services/inventory/opnameSummary.ts).
router.get('/:id', async (req, res) => {
  try {
    const so = await prisma.stockOpname.findUnique({
      where: { id: req.params.id as string },
      include: {
        createdBy: { select: { fullName: true } },
        warehouse: { select: { id: true, code: true, name: true } },
        ownerParty: OWNER_PARTY,
        items: {
          include: {
            item: { select: { id: true, name: true, code: true, unit: true, currentStock: true, averageCost: true } },
          },
          orderBy: { item: { code: 'asc' } },
        },
      },
    });
    if (!so) return res.status(404).json({ error: 'Stok opname tidak ditemukan.' });
    return res.json({ ...so, summary: await opnameSummary(prisma, so) });
  } catch (error) {
    logger.error({ error }, 'GET /stock-opname/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail stok opname.' });
  }
});

// POST /api/stock-opname — Create and submit in one step (E3-R11)
// Body: { date, warehouseId, ownerPartyId?, notes?, items: [{ itemId, actualStock, expectedSystemStock, notes?, reason? }] }:
// only the lines the user changed. systemStock is the warehouse stock as of the count date
// (stockAsOf); a line whose stock differs from expectedSystemStock refuses the count (409
// OPNAME_STOCK_CHANGED + items). Differences post on the count date.
// A line whose difference is above the normal limit needs `reason`, with ownerPartyId (consigned goods) every difference (400 OPNAME_REASON_REQUIRED + items).
// Without approval.bypass the count is queued: 202 { pendingApproval, request, message }.
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateStockOpnameSchema, req.body, res);
  if (!body) return;

  try {
    if (await needsApproval(req.user!.role)) {
      const request = await prisma.$transaction((tx) => queueOpnameInTx(tx, body, req.user!), { timeout: 30000 });
      return res.status(202).json(await opnameQueued(prisma, request, req.user!));
    }
    const result = await prisma.$transaction((tx) => submitOpnameInTx(tx, body, req.user!.userId), { timeout: 30000 });

    return res.status(201).json(result);
  } catch (error: any) {
    if (error instanceof OpnameStockChangedError) {
      return res.status(409).json({ error: error.message, code: error.code, items: error.items });
    }
    if (error instanceof OpnameReasonRequiredError) {
      return res.status(error.status).json({ error: error.message, code: error.code, items: error.items });
    }
    return handleRouteError(res, error, 'POST /stock-opname', 'Gagal membuat stok opname.');
  }
});

// PUT /api/stock-opname/:id/cancel — Cancel and reverse all adjustments
router.put('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const id = req.params.id as string;

  try {
    await prisma.$transaction(async (tx) => {
      const so = await tx.stockOpname.findUnique({ where: { id } });
      if (!so) throw new BusinessError('Stok opname tidak ditemukan.');
      if (so.status === 'Cancelled') throw new BusinessError('Stok opname sudah dibatalkan.');
      if (so.status === 'Draft') throw new BusinessError('Stok opname Draft tidak perlu dibatalkan.');
      // First write: a second concurrent cancel gets STALE_STATUS here instead of reversing the
      // stock a second time. Any later rejection rolls the claim back.
      await claimCancel(tx.stockOpname, id, { status: 'Cancelled', cancelledAt: new Date() });
      await assertPeriodsOpen(tx, [{ date: so.date }, { fiscalYearId: so.fiscalYearId, date: so.date }], 'stok opname');

      await assertNoLegacyRevaluation(tx, so);

      // Every active row the count owns (its quantity lines and Revaluation rows) comes back at its
      // own value_delta, the amounts of the journal voided below, so book = GL. A row already
      // cancelled per row (possible before E3-R2) moved its stock back already and is skipped.
      const movements = await tx.stockMovement.findMany({
        where: { referenceType: OPNAME_REFERENCE_TYPE, referenceId: so.id, isCancelled: false },
        select: { id: true, itemId: true, warehouseId: true, movementType: true, quantity: true },
      });
      // Lock all items first, then check what the reversal takes out (surplus lines) per warehouse.
      await lockInventoryRows(tx, {
        itemIds: movements.map((m) => m.itemId),
        pairs: movements.flatMap((m) => (m.warehouseId ? [{ itemId: m.itemId, warehouseId: m.warehouseId }] : [])),
      });
      await assertStockAvailable(
        tx,
        movements
          .filter((m) => INBOUND_TYPES.includes(m.movementType))
          .map((m) => ({ itemId: m.itemId, warehouseId: m.warehouseId, quantity: m.quantity.toString() })),
        { context: 'stockOpname.cancel', userId: req.user!.userId, reversal: true },
      );
      // When goods of the item went out since, the value they took differently comes back as a
      // true-up against COGS, and value left at zero stock is swept to COGS (E3-R8), journalled
      // before the count's journal is voided (lock order): book = GL.
      const reversed = await reverseDocumentMovements(
        tx, { referenceType: OPNAME_REFERENCE_TYPE, referenceId: so.id }, { userId: req.user!.userId, trueUp: 'replay', sweepAtZero: true },
      );
      await postReversalValueJournals(tx, reversed, { userId: req.user!.userId, documentLabel: `stok opname ${so.opnameNumber}` });

      // Void the opname's journals (JV-<opnameNumber> and any satellites); balances are reversed per line.
      await cancelJournalsInTx(tx, await findDocumentJournals(tx, `JV-${so.opnameNumber}`), {
        label: 'stok opname',
        trail: cancelTrail(req.user!.userId),
      });

    }, { timeout: 15000 });

    return res.json({ message: 'Stok opname dibatalkan.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'PUT /stock-opname/:id/cancel', 'Gagal membatalkan stok opname.');
  }
});

export default router;
