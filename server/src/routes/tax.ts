import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { requireCap, requirePerm } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CreateTaxConfigSchema, UpdateTaxConfigSchema } from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { reportRange } from '../utils/businessDate';
import { vatReport, vatReportRows, type ReportDays } from '../services/vat/vatReport';

const router = Router();

// Tax Config CRUD

// GET /api/tax/config — list all tax configs. Open to every signed-in user on purpose: the mount's
// requireWrite('settings') only gates writes, and the settings tax tab and invoice forms read it.
router.get('/config', async (_req, res) => {
  try {
    const configs = await prisma.taxConfig.findMany({
      orderBy: [{ isActive: 'desc' }, { type: 'asc' }, { name: 'asc' }],
    });
    return res.json(configs);
  } catch (error) {
    return handleRouteError(res, error, 'GET /tax/config', 'Gagal mengambil data konfigurasi pajak.');
  }
});

// POST /api/tax/config (requires settings edit permission)
router.post('/config', async (req, res) => {
  const body = validateBody(CreateTaxConfigSchema, req.body, res);
  if (!body) return;

  try {
    const config = await prisma.taxConfig.create({
      data: {
        name: body.name,
        rate: body.rate,
        type: body.type,
        accountId: body.accountId || null,
      },
    });
    return res.status(201).json(config);
  } catch (error) {
    return handleRouteError(res, error, 'POST /tax/config', 'Gagal membuat konfigurasi pajak.');
  }
});

// PUT /api/tax/config/:id — update tax config
router.put('/config/:id', async (req, res) => {
  const body = validateBody(UpdateTaxConfigSchema, req.body, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    const existing = await prisma.taxConfig.findUnique({ where: { id } });
    if (!existing) throw new BusinessError('Konfigurasi pajak tidak ditemukan.');

    const config = await prisma.taxConfig.update({
      where: { id },
      data: body,
    });
    return res.json(config);
  } catch (error) {
    return handleRouteError(res, error, 'PUT /tax/config/:id', 'Gagal mengubah konfigurasi pajak.');
  }
});

// DELETE /api/tax/config/:id — soft delete (set isActive=false)
router.delete('/config/:id', requireCap('doc.cancel'), async (req, res) => {
  try {
    const id = req.params.id as string;
    const existing = await prisma.taxConfig.findUnique({ where: { id } });
    if (!existing) throw new BusinessError('Konfigurasi pajak tidak ditemukan.');

    await prisma.taxConfig.update({
      where: { id },
      data: { isActive: false },
    });
    return res.json({ message: 'Konfigurasi pajak dinonaktifkan.' });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /tax/config/:id', 'Gagal menghapus konfigurasi pajak.');
  }
});

// Tax Report

const RANGE_REQUIRED = 'Parameter startDate dan endDate wajib diisi.';
const RANGE_REVERSED = 'Tanggal awal laporan pajak sesudah tanggal akhirnya.';
const ROWS_ONE_MONTH = 'Rincian laporan pajak diambil per bulan. Pilih tanggal awal dan akhir di bulan yang sama.';

type DaysResult = { ok: true; days: ReportDays } | { ok: false; error: string };

/** The days of the report; both are required, YYYY-MM-DD. */
function reportDays(query: Record<string, unknown>): DaysResult {
  const parsed = reportRange(query, {});
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const { startDay, endDay, range: { gte, lt } } = parsed;
  if (!startDay || !endDay || !gte || !lt) return { ok: false, error: RANGE_REQUIRED };
  return startDay > endDay ? { ok: false, error: RANGE_REVERSED } : { ok: true, days: { startDay, endDay, range: { gte, lt } } };
}

/** One view of the documents and the ledger, so a posting in between is no difference. */
const readOnce = <T>(read: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
  prisma.$transaction(read, { isolationLevel: 'RepeatableRead', timeout: 60_000, maxWait: 10_000 });

// GET /api/tax/report: PPN per month from the documents (rule 7), beside the PPN accounts. Needs the Reports view
// right: the mount only gates writes, which left the report open to every signed-in user.
router.get('/report', requirePerm('reports'), async (req, res) => {
  try {
    const parsed = reportDays(req.query);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    return res.json(await readOnce((tx) => vatReport(tx, parsed.days)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /tax/report', 'Gagal mengambil laporan pajak.');
  }
});

// GET /api/tax/report/rows: the documents behind the figures, for days within one month.
router.get('/report/rows', requirePerm('reports'), async (req, res) => {
  try {
    const parsed = reportDays(req.query);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const { startDay, endDay, range } = parsed.days;
    if (startDay.slice(0, 7) !== endDay.slice(0, 7)) return res.status(400).json({ error: ROWS_ONE_MONTH });
    return res.json(await readOnce((tx) => vatReportRows(tx, range)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /tax/report/rows', 'Gagal mengambil rincian laporan pajak.');
  }
});

export default router;
