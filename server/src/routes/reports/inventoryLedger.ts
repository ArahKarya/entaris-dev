/**
 * Laporan > Persediaan vs Buku Besar under /api/reports (requirePerm('reports')): /inventory-vs-ledger and its list
 * /unbilled-deliveries. Both take `asOf` (YYYY-MM-DD, end of that day; default today).
 */
import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { inventoryVsLedger } from '../../services/reports/inventoryVsLedger';
import { unbilledDeliveries } from '../../services/reports/unbilledDeliveries';
import { asOfBound } from '../../utils/businessDate';
import { handleRouteError } from '../../utils/errors';

const router = Router();

router.get('/inventory-vs-ledger', async (req, res) => {
  const bound = asOfBound(req.query.asOf);
  if (!bound.ok) return res.status(400).json({ error: bound.error });
  try {
    return res.json(await inventoryVsLedger(prisma, bound));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/inventory-vs-ledger', 'Gagal mengambil laporan Persediaan vs Buku Besar.');
  }
});

router.get('/unbilled-deliveries', async (req, res) => {
  const bound = asOfBound(req.query.asOf);
  if (!bound.ok) return res.status(400).json({ error: bound.error });
  try {
    return res.json(await unbilledDeliveries(prisma, bound.day));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/unbilled-deliveries', 'Gagal mengambil Surat Jalan yang belum ditagih.');
  }
});

export default router;
