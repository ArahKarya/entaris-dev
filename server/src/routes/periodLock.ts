// Monthly period lock (services/periodLock.ts). Mounted at /api/period-lock behind
// requirePerm('journal'), not under /api/fiscal-years: that mount needs the settings right, which
// would turn away a non-Admin role an Admin granted period.lock to.
import { Router } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { humanOnlyWhen } from '../middleware/humanOnly';
import { validateBody } from '../utils/validate';
import { SetPeriodLockSchema } from '../utils/schemas';
import { handleRouteError } from '../utils/errors';
import { getPeriodLock, setPeriodLockInTx } from '../services/periodLock';
import { AccrualRefusedError, accrueForLock, previewLock } from '../services/periodLockAccrual';

const router = Router();

// GET /api/period-lock — current lock date and the last 50 changes.
router.get('/', async (_req, res) => {
  try {
    return res.json(await getPeriodLock(prisma));
  } catch (error) {
    return handleRouteError(res, error, 'GET /period-lock', 'Gagal mengambil kunci periode.');
  }
});

const PreviewQuery = z.object({
  lockDate: z.string({ error: 'Tanggal kunci wajib diisi (YYYY-MM-DD).' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal kunci harus berformat YYYY-MM-DD.')
    .refine((d) => !isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Tanggal kunci tidak valid.'),
});

// GET /api/period-lock/accruals?lockDate=YYYY-MM-DD — per month that lock date would close: the deliveries
// without an Invoice it accrues, and the notes that would refuse it.
router.get('/accruals', async (req, res) => {
  const query = validateBody(PreviewQuery, req.query, res);
  if (!query) return;
  try {
    return res.json(await previewLock(prisma, query.lockDate));
  } catch (error) {
    return handleRouteError(res, error, 'GET /period-lock/accruals', 'Gagal memeriksa akrual Surat Jalan.');
  }
});

// PUT /api/period-lock — set, move or clear (lockDate null or clear: true) the lock date. Requires period.lock;
// a reason is required when the date moves back or is cleared. Moving over a month end first accrues its
// deliveries without an Invoice, in transactions of their own; what cannot be accrued refuses the lock (400
// with the code of the first reason and every note in `details`).
router.put('/', humanOnlyWhen('kendali_oleh_orang'), requireCap('period.lock'), async (req: AuthRequest, res) => {
  const body = validateBody(SetPeriodLockSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    if (body.lockDate) await accrueForLock(prisma, { lockDate: body.lockDate, userId: req.user!.userId });
    const result = await prisma.$transaction(
      (tx: Prisma.TransactionClient) =>
        setPeriodLockInTx(tx, { lockDate: body.lockDate, reason: body.reason, userId: req.user!.userId }),
      { timeout: 15000 },
    );
    const message = !result.changed
      ? 'Kunci periode tidak berubah.'
      : result.lockDate === null
        ? 'Kunci periode dibuka.'
        : 'Kunci periode disimpan.';
    return res.json({ message, ...result });
  } catch (error) {
    if (error instanceof AccrualRefusedError) {
      return res.status(error.status).json({ error: error.message, code: error.code, details: error.refusals, refusalCount: error.count });
    }
    return handleRouteError(res, error, 'PUT /period-lock', 'Gagal menyimpan kunci periode.');
  }
});

export default router;
