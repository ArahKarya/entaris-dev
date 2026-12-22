import { Router, type Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { systemAccounts } from '../services/systemAccounts';
import { INFLOW_PAYMENT_TYPES, paymentOnCashAccountSql } from '../services/paymentList';
import { logger } from '../lib/logger';
import fixedAssetsRouter from './dashboard/fixedAssets';
import { requestLanguage } from '../middleware/responseLanguage';
import { asOfBound, businessToday, reportRange, sqlBusinessTs } from '../utils/businessDate';
import { handleRouteError } from '../utils/errors';
import {
  dashboardMetrics, expenseByAccount, financialRatios, profitByMonth, topCustomers, topVendors,
} from '../services/reports/dashboardFinance';
import { agingAsOf } from '../services/reports/agingAsOf';
import { agingWidgetView, inAgingSnapshot, openDocumentsNow, overdueView, upcomingDueView } from '../services/reports/agingViews';

/** Chart month labels follow the UI language the client sends. */
const monthLocale = (req: Pick<Request, 'get'>): string => (requestLanguage(req) === 'en' ? 'en-US' : 'id-ID');

/** `YYYY-MM` -> short month label ("Feb 26"); formatted in UTC so the host TZ cannot shift it. */
const monthLabel = (key: string, locale: string): string =>
  new Date(`${key}-15T00:00:00.000Z`).toLocaleString(locale, { month: 'short', year: '2-digit', timeZone: 'UTC' });

const router = Router();

type DashboardRange = { gte: Date; lt: Date; startDay: string; endDay: string };

/** First day of the business month `monthsBack` months before today's month. */
function monthStartBack(today: string, monthsBack: number): string {
  const [y, m] = today.split('-').map(Number);
  const idx = y * 12 + (m - 1) - monthsBack;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}-01`;
}

/**
 * Optional startDate / endDate (inclusive business days, WIB) as a half-open range; defaults
 * to `monthsBack` whole months before the current month through today. Null when malformed
 * (400 already sent).
 */
function dashboardRange(
  req: { query: Record<string, unknown> },
  res: { status: (code: number) => { json: (body: unknown) => unknown } },
  monthsBack: number,
): DashboardRange | null {
  const today = businessToday();
  const parsed = reportRange(req.query, { start: monthStartBack(today, monthsBack), end: today });
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return null;
  }
  // Both defaults are set, so every bound is present.
  return { gte: parsed.range.gte!, lt: parsed.range.lt!, startDay: parsed.startDay!, endDay: parsed.endDay! };
}

// Sub-router untuk widget Aset Tetap (single comprehensive endpoint).
router.use('/fixed-assets', fixedAssetsRouter);

// GET /api/dashboard/metrics — KPI balances at the end of the period (default current month) and
// the period's net profit, from the ledger by system-account role (services/reports/dashboardFinance.ts).
router.get('/metrics', async (req, res) => {
  const range = dashboardRange(req, res, 0);
  if (!range) return;
  try {
    const m = await dashboardMetrics(prisma, range);
    return res.json({
      asOf: m.asOf,
      cashBalance: m.cashBalance.toNumber(),
      accountsReceivable: m.accountsReceivable.toNumber(),
      accountsPayable: m.accountsPayable.toNumber(),
      vendorDeposit: m.vendorDeposit.toNumber(),
      inventoryValue: m.inventoryValue.toNumber(),
      netProfit: m.netProfit.toNumber(),
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/metrics', 'Gagal mengambil metrik dashboard.');
  }
});

// GET /api/dashboard/charts — revenue vs expense per business month (default 6 months), signs kept
router.get('/charts', async (req, res) => {
  const range = dashboardRange(req, res, 5);
  if (!range) return;
  try {
    const locale = monthLocale(req);
    const months = await profitByMonth(prisma, range);
    return res.json(months.map((m) => ({
      name: monthLabel(m.key, locale),
      pendapatan: m.revenue.toNumber(),
      beban: m.expense.toNumber(),
    })));
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/charts', 'Gagal mengambil data chart.');
  }
});

// GET /api/dashboard/top-customers — top Customers by DPP less returns in the
// period startDate/endDate (default current month), services/reports/dashboardFinance.ts
router.get('/top-customers', async (req, res) => {
  const range = dashboardRange(req, res, 0);
  if (!range) return;
  try {
    const rows = await topCustomers(prisma, range);
    return res.json(rows.map((r) => ({
      rank: r.rank,
      partyId: r.partyId,
      partyName: r.partyName,
      total: r.total.toNumber(),
      documents: r.documents.toNumber(),
      returns: r.returns.toNumber(),
    })));
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/top-customers', 'Gagal mengambil data customer teratas.');
  }
});

// GET /api/dashboard/overdue — invoices open now past their age day (due date, else invoice date; the
// one age rule of services/reports/agingAsOf.ts), most days first.
router.get('/overdue', async (_req, res) => {
  try {
    const docs = await openDocumentsNow(prisma, businessToday());
    return res.json(overdueView(docs, 10));
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/overdue error');
    return res.status(500).json({ error: 'Gagal mengambil data invoice jatuh tempo.' });
  }
});

// GET /api/dashboard/upcoming-due — faktur penjualan/pembelian yang BELUM jatuh
// tempo tapi jatuh tempo dalam 14 hari ke depan (pelengkap /overdue).
router.get('/upcoming-due', async (_req, res) => {
  try {
    const docs = await openDocumentsNow(prisma, businessToday());
    return res.json(upcomingDueView(docs, 14, 8));
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/upcoming-due error');
    return res.status(500).json({ error: 'Gagal mengambil invoice akan jatuh tempo.' });
  }
});

// GET /api/dashboard/expense-breakdown — expense per account for the period (default current month);
// every account with a nonzero net, a net credit shown negative
router.get('/expense-breakdown', async (req, res) => {
  const range = dashboardRange(req, res, 0);
  if (!range) return;
  try {
    const rows = await expenseByAccount(prisma, range);
    return res.json(rows.map((r) => ({ ...r, amount: r.amount.toNumber() })));
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/expense-breakdown', 'Gagal mengambil data breakdown beban.');
  }
});

// GET /api/dashboard/stock-alerts — items where currentStock < minimumStock
router.get('/stock-alerts', async (req, res) => {
  try {
    const rawAlerts = await prisma.$queryRaw<any[]>`
      SELECT id, code, name, unit, category, current_stock AS "currentStock", minimum_stock AS "minimumStock"
      FROM inventory_items
      WHERE is_active = true AND minimum_stock > 0 AND current_stock <= minimum_stock
      ORDER BY current_stock ASC
      LIMIT 20
    `;

    const alerts = rawAlerts.map((item) => ({
      id: item.id,
      code: item.code,
      name: item.name,
      unit: item.unit,
      currentStock: Number(item.currentStock),
      minimumStock: Number(item.minimumStock),
      status: Number(item.currentStock) === 0 ? 'Habis' : 'Rendah',
    }));

    return res.json(alerts);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/stock-alerts error');
    return res.status(500).json({ error: 'Gagal mengambil data stok alert.' });
  }
});

// GET /api/dashboard/pending-do — Surat Jalan Submitted yang belum jadi
// invoice. Dipakai widget Dashboard supaya DO lama tidak terlupa diinvoice
// (kasus: DO nyangkut berhari-hari tanpa diinvoice).
router.get('/pending-do', async (_req, res) => {
  try {
    const rows = await prisma.deliveryOrder.findMany({
      where: { status: 'Submitted', invoiceId: null },
      include: {
        customer: { select: { id: true, name: true } },
        items: { select: { quantity: true, unit: true } },
      },
      orderBy: { date: 'asc' },
      take: 50,
    });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const result = rows.map((d) => {
      const doDate = new Date(d.date);
      doDate.setHours(0, 0, 0, 0);
      const ageDays = Math.max(0, Math.floor((today.getTime() - doDate.getTime()) / 86400000));
      const totalQty = d.items.reduce((s, it) => s + Number(it.quantity), 0);
      const unit = d.items[0]?.unit ?? '';
      return {
        id: d.id,
        doNumber: d.doNumber,
        date: d.date,
        customer: d.customer,
        itemCount: d.items.length,
        totalQty,
        unit,
        ageDays,
      };
    });
    return res.json(result);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/pending-do error');
    return res.status(500).json({ error: 'Gagal mengambil DO pending.' });
  }
});

// GET /api/dashboard/negative-stock — items dengan stok < 0 (item-level atau
// per-gudang). Plus latest movement utk konteks "siapa & kapan & kenapa".
// Used by the dashboard widget that monitors approval-bypass roles.
router.get('/negative-stock', async (_req, res) => {
  try {
    const items = await prisma.$queryRaw<any[]>`
      SELECT
        ii.id, ii.code, ii.name, ii.unit, ii.current_stock AS "currentStock",
        (
          SELECT json_agg(json_build_object(
            'warehouseCode', w.code,
            'warehouseName', w.name,
            'currentStock', invs.current_stock
          ))
          FROM inventory_stocks invs
          JOIN warehouses w ON w.id = invs.warehouse_id
          WHERE invs.item_id = ii.id AND invs.current_stock < 0
        ) AS "negativeWarehouses",
        (
          SELECT sm.created_at FROM stock_movements sm
          WHERE sm.item_id = ii.id AND sm.is_cancelled = false
          ORDER BY sm.created_at DESC LIMIT 1
        ) AS "lastMovementAt"
      FROM inventory_items ii
      WHERE ii.is_active = true
        AND (
          ii.current_stock < 0
          OR EXISTS (
            SELECT 1 FROM inventory_stocks invs
            WHERE invs.item_id = ii.id AND invs.current_stock < 0
          )
        )
      ORDER BY ii.current_stock ASC
      LIMIT 50
    `;
    const result = items.map((i) => ({
      id: i.id,
      code: i.code,
      name: i.name,
      unit: i.unit,
      currentStock: Number(i.currentStock),
      negativeWarehouses: i.negativeWarehouses || [],
      lastMovementAt: i.lastMovementAt,
    }));
    return res.json(result);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/negative-stock error');
    return res.status(500).json({ error: 'Gagal mengambil data stok minus.' });
  }
});

// GET /api/dashboard/cash-flow — daily cash in/out for period (default current month)
router.get('/cash-flow', async (req, res) => {
  try {
    const range = dashboardRange(req, res, 0);
    if (!range) return;

    // Bucket by WIB business day (YYYY-MM-DD); offset is a bound parameter, hence GROUP BY 1.
    // In per INFLOW_PAYMENT_TYPES; every other payment type (deposits and refunds too) is out. A deposit
    // credit (a return's or an overpaid rest's) sits on the deposit account and moves no cash.
    const inflow = Prisma.join(INFLOW_PAYMENT_TYPES);
    const rows = await prisma.$queryRaw<Array<{ day: string; cash_in: number; cash_out: number }>>`
      SELECT to_char(${sqlBusinessTs(Prisma.sql`p.date`)}, 'YYYY-MM-DD') AS day,
             COALESCE(SUM(CASE WHEN p.payment_type::text IN (${inflow}) THEN p.amount ELSE 0 END), 0) AS cash_in,
             COALESCE(SUM(CASE WHEN p.payment_type::text NOT IN (${inflow}) THEN p.amount ELSE 0 END), 0) AS cash_out
        FROM payments p
        JOIN accounts a ON a.id = p.account_id
       WHERE p.date >= ${range.gte}
         AND p.date < ${range.lt}
         AND p.status = 'Submitted'
         AND ${paymentOnCashAccountSql('a')}
       GROUP BY 1
       ORDER BY 1
    `;

    const days = rows.map((r) => ({
      date: r.day,
      cashIn: Number(r.cash_in),
      cashOut: Number(r.cash_out),
    }));

    const totalIn = days.reduce((s, d) => s + d.cashIn, 0);
    const totalOut = days.reduce((s, d) => s + d.cashOut, 0);

    res.json({ days, totalIn, totalOut, net: totalIn - totalOut });
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/cash-flow error');
    res.status(500).json({ error: 'Gagal mengambil data cash flow.' });
  }
});

// GET /api/dashboard/financial-ratios — ratios at the end of business day `date` (default today)
// from the balance sheet: current groups by report group, equity with the profit to date
router.get('/financial-ratios', async (req, res) => {
  const asOf = asOfBound(req.query.date);
  if (!asOf.ok) return res.status(400).json({ error: asOf.error });
  try {
    const r = await financialRatios(prisma, asOf.day);
    return res.json({
      asOf: r.asOf,
      currentRatio: r.currentRatio.toNumber(),
      debtToEquity: r.debtToEquity.toNumber(),
      debtToAsset: r.debtToAsset.toNumber(),
      currentAssets: r.currentAssets.toNumber(),
      currentLiabilities: r.currentLiabilities.toNumber(),
      totalAssets: r.totalAssets.toNumber(),
      totalLiabilities: r.totalLiabilities.toNumber(),
      totalEquity: r.totalEquity.toNumber(),
      unclassifiedAccounts: r.unclassifiedAccounts,
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/financial-ratios', 'Gagal menghitung rasio keuangan.');
  }
});

// GET /api/dashboard/monthly-profit — monthly profit trend (default 12 months, startDate/endDate), signs kept
router.get('/monthly-profit', async (req, res) => {
  const range = dashboardRange(req, res, 11);
  if (!range) return;
  try {
    const locale = monthLocale(req);
    const months = await profitByMonth(prisma, range);
    return res.json(months.map((m) => ({
      name: monthLabel(m.key, locale),
      revenue: m.revenue.toNumber(),
      expense: m.expense.toNumber(),
      profit: m.revenue.sub(m.expense).toNumber(),
    })));
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/monthly-profit', 'Gagal mengambil data profit bulanan.');
  }
});

// GET /api/dashboard/aging-summary?asOf= — receivable and payable aging buckets as of the end of a
// business day (default today) from the aging report's reconstruction; totals = the GL (E2-R18).
router.get('/aging-summary', async (req, res) => {
  const asOf = asOfBound(req.query.asOf);
  if (!asOf.ok) return res.status(400).json({ error: asOf.error });
  try {
    const [ar, ap] = await inAgingSnapshot(prisma, async (tx) => [
      await agingAsOf(tx, 'RECEIVABLE', asOf.day),
      await agingAsOf(tx, 'PAYABLE', asOf.day),
    ] as const);
    return res.json(agingWidgetView(ar, ap, requestLanguage(req)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/aging-summary', 'Gagal mengambil data aging.');
  }
});

// GET /api/dashboard/cash-position — saldo per akun kas/bank
router.get('/cash-position', async (_req, res) => {
  try {
    const cashAccounts = await systemAccounts.getAccounts('CASH');
    const ids = cashAccounts.map((a) => a.id);
    if (ids.length === 0) return res.json({ accounts: [], total: 0 });

    const accounts = await prisma.account.findMany({
      where: { id: { in: ids }, isActive: true, isGroup: false },
      select: { id: true, accountNumber: true, name: true, balance: true },
      orderBy: { accountNumber: 'asc' },
    });

    const data = accounts.map((a) => ({
      accountId: a.id,
      accountNumber: a.accountNumber,
      name: a.name,
      balance: Number(a.balance),
    }));
    const total = data.reduce((s, a) => s + a.balance, 0);

    return res.json({ accounts: data, total });
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/cash-position error');
    return res.status(500).json({ error: 'Gagal mengambil data posisi kas.' });
  }
});

// GET /api/dashboard/top-vendors — top Suppliers by invoice total less returns in
// the period startDate/endDate (default current month), services/reports/dashboardFinance.ts
router.get('/top-vendors', async (req, res) => {
  const range = dashboardRange(req, res, 0);
  if (!range) return;
  try {
    const rows = await topVendors(prisma, range);
    return res.json(rows.map((r) => ({
      rank: r.rank,
      partyId: r.partyId,
      partyName: r.partyName,
      total: r.total.toNumber(),
      documents: r.documents.toNumber(),
      returns: r.returns.toNumber(),
    })));
  } catch (error) {
    return handleRouteError(res, error, 'GET /dashboard/top-vendors', 'Gagal mengambil data supplier teratas.');
  }
});

export default router;
