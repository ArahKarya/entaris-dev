/** What a stock count is measured against: GET /api/stock-opname/shrinkage and /by-warehouse. Read only. */
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { countStateByWarehouse } from '../services/inventory/opnameByWarehouse';
import { countLimits, OPNAME_REASON_MIN } from '../services/inventory/opnameLimit';
import { qtyAsOf } from '../services/inventory/stockAsOf';
import { SHRINKAGE_WINDOW_MONTHS } from '../services/production/averageShrinkage';
import { businessToday, parseDateParam } from '../utils/businessDate';
import { handleRouteError } from '../utils/errors';
import { firstString } from '../utils/listQuery';

const router = Router();

// GET /shrinkage?warehouseId&date&itemId? : the normal limit per item for a count of that warehouse and day
// (default today). { warehouseId, date, months, reasonMin, items: [{ itemId, ratePct, basis, runCount, takenQty,
// limitQty }] }. An item left out has no production history: its limit is 0.
router.get('/shrinkage', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const warehouseId = firstString(query.warehouseId);
    if (!warehouseId) return res.status(400).json({ error: 'Gudang opname wajib dipilih.' });
    const day = parseDateParam(query.date);
    if (day === null) return res.status(400).json({ error: 'Parameter date tidak valid.' });
    if (!(await prisma.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true } }))) {
      return res.status(400).json({ error: 'Gudang opname tidak ditemukan.' });
    }
    const date = day ?? businessToday();
    const itemId = firstString(query.itemId);
    const items = await prisma.inventoryItem.findMany({ where: itemId ? { id: itemId } : {}, select: { id: true }, orderBy: { code: 'asc' } });
    const systemStock = await qtyAsOf(prisma, { warehouseId, itemIds: items.map((i) => i.id), day: date });
    const limits = [...await countLimits(prisma, { warehouseId, day: date, systemStock })].filter(([, l]) => l.basis !== 'NONE');
    return res.json({
      warehouseId, date, months: SHRINKAGE_WINDOW_MONTHS, reasonMin: OPNAME_REASON_MIN,
      items: limits.map(([id, l]) => ({
        itemId: id, ratePct: l.ratePct.toNumber(), basis: l.basis, runCount: l.runCount, takenQty: l.takenQty.toNumber(), limitQty: l.limitQty.toNumber(),
      })),
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /stock-opname/shrinkage', 'Gagal mengambil batas wajar selisih stok.');
  }
});

// GET /by-warehouse : { data: [{ warehouseId, code, name, itemsNeverCounted, consignedNeverCounted, lastCount, openDraft }] } of the active warehouses.
router.get('/by-warehouse', async (_req, res) => {
  try {
    return res.json({ data: await countStateByWarehouse(prisma) });
  } catch (error) {
    return handleRouteError(res, error, 'GET /stock-opname/by-warehouse', 'Gagal mengambil data opname per gudang.');
  }
});

export default router;
