// Operational reports (HPP, payable/receivable schedules, daily). Mounted by reports.ts under
// /api/reports, which requires the reports permission in index.ts.
import { Router, type Request, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { buildStockSnapshot } from '../../services/stockSnapshot';
import { accruedRevenueInRange } from '../../services/reports/accruedSales';
import { postedSalesCost, returnDppInRange, type CostRange } from '../../services/reports/postedSalesCost';
import { hppResponse, profitabilityResponse } from '../../services/reports/postedSalesCostResponse';
import { productionRunCostsInRange } from '../../services/reports/productionCostSummary';
import { productionCostSummaryResponse } from '../../services/reports/productionCostSummaryResponse';
import { dailyProduction } from '../../services/reports/dailyProduction';
import { dailyFinance, dailyFinanceResponse, invoiceDpp, outstandingByDocument } from '../../services/reports/dailyFinance';
import { translateMessage } from '../../i18n/translateMessage';
import { requestLanguage } from '../../middleware/responseLanguage';
import { asOfBound, businessDayRange, businessToday, reportRange } from '../../utils/businessDate';
import type { AgingSide } from '../../services/reports/agingAsOf';
import {
  NO_PARTY_LABEL, inAgingSnapshot, openDocumentsNow, parseScheduleQuery, scheduleDocuments, scheduleRow, scheduleView,
} from '../../services/reports/agingViews';
import { sendExcel } from '../../services/exports/excelFile';
import { scheduleExport } from '../../services/exports/listExports';
import { DEFAULT_LANGUAGE } from '../../utils/language';
import { handleRouteError } from '../../utils/errors';

const router = Router();

/** Default report window: from the 1st of this business year (`'year'`) or month (`'month'`) through today. */
function defaultWindow(from: 'year' | 'month'): { start: string; end: string } {
  const today = businessToday();
  return { start: from === 'year' ? `${today.slice(0, 4)}-01-01` : `${today.slice(0, 7)}-01`, end: today };
}

/** The posted-cost report window; reportRange fills both ends from the year default. */
function postedCostWindow(query: Record<string, unknown>):
  | { ok: true; range: CostRange; period: { start: string; end: string } }
  | { ok: false; error: string } {
  const parsed = reportRange(query, defaultWindow('year'));
  if (!parsed.ok) return parsed;
  const { gte, lt } = parsed.range;
  const { startDay, endDay } = parsed;
  if (!gte || !lt || !startDay || !endDay) return { ok: false, error: 'Parameter startDate tidak valid.' };
  return { ok: true, range: { gte, lt }, period: { start: startDay, end: endDay } };
}

// GET /api/reports/hpp: revenue (DPP neto), posted COGS and gross margin per SKU, net of the period's
// sales returns, with the COGS-account self-check (services/reports/postedSalesCost.ts, E3-R14).
router.get('/hpp', async (req, res) => {
  const costWindow = postedCostWindow(req.query);
  if (!costWindow.ok) return res.status(400).json({ error: costWindow.error });
  const { range, period } = costWindow;

  try {
    const data = await postedSalesCost(prisma, range);
    return res.json(hppResponse(data, period));
  } catch (error) {
    logger.error({ error }, 'GET /reports/hpp error');
    return res.status(500).json({ error: 'Gagal mengambil laporan HPP.' });
  }
});

// GET /api/reports/profitability-per-sku: the same posted figures (loadedCogs = posted COGS), with
// "material at today's average" kept only as a labelled comparator.
router.get('/profitability-per-sku', async (req, res) => {
  const costWindow = postedCostWindow(req.query);
  if (!costWindow.ok) return res.status(400).json({ error: costWindow.error });
  const { range, period } = costWindow;

  try {
    const data = await postedSalesCost(prisma, range);
    return res.json(profitabilityResponse(data, period));
  } catch (error) {
    logger.error({ error }, 'GET /reports/profitability-per-sku error');
    return res.status(500).json({ error: 'Gagal mengambil laporan profitability per SKU.' });
  }
});

// GET /api/reports/production-cost-summary: per main output x warehouse, from what each run posted
// (services/reports/productionCostSummary.ts, E6-R12): material and packaging value out, kg through
// massUnits, conversion = the conversion account credit; runs without a main output are rows of their
// own and in the total. Read-only, no journal.
router.get('/production-cost-summary', async (req, res) => {
  const parsed = reportRange(req.query, defaultWindow('month'));
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  const { gte, lt } = parsed.range;
  if (!gte || !lt) return res.status(400).json({ error: 'Parameter startDate tidak valid.' });
  const period = { start: parsed.startDay, end: parsed.endDay };

  try {
    const warehouseId = typeof req.query.warehouseId === 'string' && req.query.warehouseId ? req.query.warehouseId : null;
    const figures = await productionRunCostsInRange(prisma, { gte, lt });
    return res.json(productionCostSummaryResponse(figures, period, warehouseId));
  } catch (error) {
    logger.error({ error }, 'GET /reports/production-cost-summary error');
    return res.status(500).json({ error: 'Gagal mengambil laporan modal produksi.' });
  }
});

// GET /api/reports/payable-schedule and /receivable-schedule — invoices open now (any date, stored
// outstanding) by the day they age from (due date, else invoice date: the one age rule of
// services/reports/agingAsOf.ts), aged on today. Optional: search, partyId, status, startDate/endDate (due
// day), sort, and page/limit; without page and limit every matching invoice.
const answerSchedule = async (req: Request, res: Response, side: AgingSide, label: string, fallback: string) => {
  try {
    const parsed = parseScheduleQuery(req.query);
    if (!parsed.ok) return void res.status(400).json({ error: parsed.error });
    const docs = await openDocumentsNow(prisma, businessToday(), [side]);
    res.json(scheduleView(docs, side, parsed.query));
  } catch (error) {
    logger.error({ error }, `GET /reports/${label} error`);
    res.status(500).json({ error: fallback });
  }
};

// The same invoices as an Excel file.
const answerScheduleFile = async (req: Request, res: Response, side: AgingSide, label: string) => {
  try {
    const parsed = parseScheduleQuery(req.query);
    if (!parsed.ok) return void res.status(400).json({ error: parsed.error });
    const docs = scheduleDocuments(await openDocumentsNow(prisma, businessToday(), [side]), parsed.query);
    await sendExcel(res, prisma, scheduleExport(docs.map(scheduleRow), side, requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    handleRouteError(res, error, `GET /reports/${label}/export`, 'Gagal mengekspor data.');
  }
};

router.get('/payable-schedule/export', (req, res) => answerScheduleFile(req, res, 'PAYABLE', 'payable-schedule'));
router.get('/receivable-schedule/export', (req, res) => answerScheduleFile(req, res, 'RECEIVABLE', 'receivable-schedule'));
router.get('/payable-schedule', (req, res) => answerSchedule(req, res, 'PAYABLE', 'payable-schedule', 'Gagal mengambil jadwal hutang.'));
router.get('/receivable-schedule', (req, res) => answerSchedule(req, res, 'RECEIVABLE', 'receivable-schedule', 'Gagal mengambil jadwal piutang.'));

// GET /api/reports/daily — consolidated daily activity report. The finance blocks (cash, receivables,
// payables, deposits) are as of the end of the report day from the ledger (services/reports/
// dailyFinance.ts, E2-R24), and so is what was left on each of the day's invoices; revenue is DPP net
// of the day's returns (owner default #6).
router.get('/daily', async (req, res) => {
  const asOf = asOfBound(req.query.date);
  if (!asOf.ok) return res.status(400).json({ error: asOf.error });
  const dateStr = asOf.day;
  const dayRange = businessDayRange(dateStr);

  try {
    const activeStatus = { notIn: ['Draft' as const, 'Cancelled' as const] };
    const itemSelect = { itemName: true, quantity: true, unit: true, amount: true, taxPct: true, pphPct: true } as const;

    const [salesInvoices, purchaseInvoices, production, manualJournals, returnDpp, accruedRevenue] = await Promise.all([
      prisma.salesInvoice.findMany({
        where: { date: dayRange, status: activeStatus },
        include: { customer: { select: { name: true } }, items: { select: itemSelect } },
        orderBy: { date: 'asc' },
      }),
      prisma.purchaseInvoice.findMany({
        where: { date: dayRange, status: activeStatus },
        include: { supplier: { select: { name: true } }, items: { select: itemSelect } },
        orderBy: { date: 'asc' },
      }),
      dailyProduction(prisma, dayRange),
      prisma.journalEntry.count({ where: { date: dayRange, status: 'Submitted' } }),
      returnDppInRange(prisma, dayRange),
      accruedRevenueInRange(prisma, dayRange),
    ]);
    const finance = await inAgingSnapshot(prisma, (tx) => dailyFinance(tx, dateStr));
    const ZERO = new Prisma.Decimal(0);
    const arLeft = outstandingByDocument(finance.receivable);
    const apLeft = outstandingByDocument(finance.payable);
    const salesLeft = salesInvoices.map((si) => arLeft.get(si.id) ?? ZERO);
    const purchaseLeft = purchaseInvoices.map((pi) => apLeft.get(pi.id) ?? ZERO);
    const total = (values: Prisma.Decimal[]) => values.reduce((s, v) => s.add(v), ZERO).toNumber();
    const returned = new Prisma.Decimal(returnDpp.toString());

    const lineOut = (it: (typeof salesInvoices)[number]['items'][number]) =>
      ({ itemName: it.itemName, quantity: Number(it.quantity), unit: it.unit, amount: Number(it.amount) });
    const salesRows = salesInvoices.map((si) => ({ si, dpp: invoiceDpp(si) }));
    const grossDpp = salesRows.reduce((s, r) => s.add(r.dpp), ZERO);
    const sales = {
      invoices: salesRows.map(({ si, dpp }, i) => ({
        invoiceNumber: si.invoiceNumber,
        customerName: si.customer?.name || '—',
        items: si.items.map(lineOut),
        totalQty: si.items.reduce((s, it) => s + Number(it.quantity), 0),
        dpp: dpp.toNumber(),
        grandTotal: Number(si.grandTotal),
        // As of the end of the report day (the receivables block's documents), not today's stored value.
        outstanding: salesLeft[i]!.toNumber(),
      })),
      summary: {
        count: salesInvoices.length,
        // DPP of the day's invoices less the DPP of the returns dated that day, without PPN / PPh.
        totalRevenue: grossDpp.sub(returned).toNumber(),
        returnRevenue: returned.toNumber(),
        // Posted by the month-end accrual that day, or taken back on the first day after; not in totalRevenue.
        accruedRevenue: accruedRevenue.toNumber(),
        totalNewReceivables: total(salesLeft),
        totalQty: salesInvoices.reduce((s, si) => s + si.items.reduce((ss, it) => ss + Number(it.quantity), 0), 0),
      },
    };

    const purchases = {
      invoices: purchaseInvoices.map((pi, i) => ({
        invoiceNumber: pi.invoiceNumber,
        supplierName: pi.supplier?.name || '—',
        items: pi.items.map(lineOut),
        totalQty: pi.items.reduce((s, it) => s + Number(it.quantity), 0),
        grandTotal: Number(pi.grandTotal),
        outstanding: purchaseLeft[i]!.toNumber(),
      })),
      summary: {
        count: purchaseInvoices.length,
        totalSpend: purchaseInvoices.reduce((s, pi) => s + Number(pi.grandTotal), 0),
        totalNewPayables: total(purchaseLeft),
        totalQty: purchaseInvoices.reduce((s, pi) => s + pi.items.reduce((ss, it) => ss + Number(it.quantity), 0), 0),
      },
    };

    const lang = requestLanguage(req) ?? 'id';
    const financeBlocks = dailyFinanceResponse(finance, manualJournals, translateMessage(NO_PARTY_LABEL, lang));

    // Stock snapshot per warehouse as of end of day.
    const snapshot = await buildStockSnapshot(dateStr);
    const stock = {
      asOfDate: snapshot.asOfDate,
      valuationNote: translateMessage(snapshot.valuationNote, lang),
      warehouses: snapshot.warehouses.map((w) => ({
        code: w.code,
        name: w.name,
        location: w.location,
        isDefault: w.isDefault,
        itemCount: w.itemCount,
        totalValue: w.totalValue,
        items: w.items.map((it) => ({
          code: it.code,
          name: it.name,
          unit: it.unit,
          qty: it.qty,
          averageCost: it.averageCost,
          value: it.value,
        })),
      })),
      summary: {
        totalWarehouses: snapshot.warehouses.length,
        totalItemLines: snapshot.warehouses.reduce((s, w) => s + w.itemCount, 0),
        totalNegative: snapshot.warehouses.reduce(
          (s, w) => s + w.items.filter((i) => i.qty < 0).length, 0),
        grandTotalValue: snapshot.grandTotalValue,
        // Book value no warehouse holds (stock <= 0 or item vs warehouse drift): part of the total.
        unassignedValue: snapshot.unassignedValue,
      },
    };

    return res.json({
      date: dateStr,
      sales,
      purchases,
      production,
      ...financeBlocks,
      stock,
    });
  } catch (error) {
    logger.error({ error }, 'GET /reports/daily error');
    return res.status(500).json({ error: 'Gagal mengambil laporan harian.' });
  }
});

export default router;
