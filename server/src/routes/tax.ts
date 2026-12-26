import { Router } from 'express';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { requireCap, requirePerm } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CreateTaxConfigSchema, UpdateTaxConfigSchema } from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { invoiceTaxSummary } from '../services/invoiceTaxSummary';
import { vatLedgerCheck } from '../services/reports/vatLedgerCheck';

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
    return handleRouteError(res, error, 'PUT /tax/config/:id', 'Gagal mengupdate konfigurasi pajak.');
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

// GET /api/tax/report — tax summary grouped by month. Needs the Reports view right: the mount only
// gates writes, which left the report open to every signed-in user.
router.get('/report', requirePerm('reports'), async (req, res) => {
  try {
    const startDate = req.query.startDate as string | undefined;
    const endDate = req.query.endDate as string | undefined;
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Parameter startDate dan endDate wajib diisi.' });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);

    const counted = {
      where: {
        date: { gte: start, lte: end },
        status: { in: ['Submitted' as const, 'Paid' as const, 'PartiallyPaid' as const, 'Overdue' as const] },
      },
    };
    const lineSelect = { quantity: true, rate: true, discount: true, amount: true, taxPct: true, pphPct: true } as const;
    const salesInvoices = await prisma.salesInvoice.findMany({
      ...counted,
      select: { date: true, grandTotal: true, taxPct: true, items: { select: lineSelect } },
    });
    const purchaseInvoices = await prisma.purchaseInvoice.findMany({
      ...counted,
      select: { date: true, grandTotal: true, taxPct: true, items: { select: { ...lineSelect, potonganItem: true } } },
    });

    const NO_VAT = { output: new Decimal(0), input: new Decimal(0) };
    const monthMap = new Map<string, { output: Decimal; input: Decimal }>();
    const add = (side: 'output' | 'input', date: Date, ppn: Decimal) => {
      if (ppn.lte(0)) return;
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      const month = monthMap.get(key) ?? NO_VAT;
      monthMap.set(key, { ...month, [side]: month[side].plus(ppn) });
    };
    for (const inv of salesInvoices) add('output', inv.date, invoiceTaxSummary('sales', inv).ppn);
    for (const inv of purchaseInvoices) add('input', inv.date, invoiceTaxSummary('purchase', inv).ppn);

    // PPh is not calculated yet (it waits for the tax decisions): null, never 0, which would read as
    // "nothing to deposit".
    const row = ({ output, input }: { output: Decimal; input: Decimal }) => ({
      ppnKeluaran: output.toNumber(),
      ppnMasukan: input.toNumber(),
      pph: null,
      net: output.minus(input).toNumber(),
    });
    const months = [...monthMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, vat]) => ({ month, ...row(vat) }));
    const totals = row([...monthMap.values()].reduce(
      (s, vat) => ({ output: s.output.plus(vat.output), input: s.input.plus(vat.input) }), NO_VAT,
    ));

    const glCheck = await vatLedgerCheck(prisma, { start: startDate, end: endDate }, { output: totals.ppnKeluaran, input: totals.ppnMasukan });
    return res.json({ months, totals, glCheck });
  } catch (error) {
    return handleRouteError(res, error, 'GET /tax/report', 'Gagal mengambil laporan pajak.');
  }
});

export default router;
