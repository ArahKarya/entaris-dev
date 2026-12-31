import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { handleRouteError } from '../utils/errors';
import { parseListPaging } from '../utils/listQuery';
import auditRepairApprovalsRouter from './auditRepairApprovals';
import { getRepairRun, listLegacyRepairs, listRepairRunRows, listRepairRuns } from '../services/repair/repairRunHistory';

// Mounted by routes/audit.ts under /api/audit-logs/repair-runs, behind its requirePerm('audit').
// Read-only: a repair is started and undone from the command line only, and approved in auditRepairApprovals.ts.
const router = Router();

// GET /api/audit-logs/repair-runs?page&limit — repair runs, newest first, and the older repairs without a run
router.get('/', async (req, res) => {
  try {
    const { page, limit, skip } = parseListPaging(req.query, { defaultLimit: 25, maxLimit: 200 });
    const { data, total } = await listRepairRuns(prisma, { skip, take: limit });
    return res.json({ data, total, page, limit, legacy: await listLegacyRepairs(prisma) });
  } catch (error) {
    return handleRouteError(res, error, 'GET /audit-logs/repair-runs', 'Gagal mengambil riwayat perbaikan data.');
  }
});

// Before /:runId, which would take "approvals" for a run.
router.use('/approvals', auditRepairApprovalsRouter);

// GET /api/audit-logs/repair-runs/:runId?page&limit — one run and its rows with the values before and after
router.get('/:runId', async (req, res) => {
  try {
    const { page, limit, skip } = parseListPaging(req.query, { defaultLimit: 50, maxLimit: 200 });
    const run = await getRepairRun(prisma, String(req.params.runId));
    if (!run) return res.status(404).json({ error: 'Perbaikan data tidak ditemukan.' });
    const { data, total } = await listRepairRunRows(prisma, run, { skip, take: limit });
    return res.json({ run, data, total, page, limit });
  } catch (error) {
    return handleRouteError(res, error, 'GET /audit-logs/repair-runs/:runId', 'Gagal mengambil rincian perbaikan data.');
  }
});

export default router;
