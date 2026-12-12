import { Router, type Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { systemAccounts } from '../services/systemAccounts';
import { INFLOW_PAYMENT_TYPES, paymentOnCashAccountSql } from '../services/paymentList';
import { logger } from '../lib/logger';
import fixedAssetsRouter from './dashboard/fixedAssets';
import { requestLanguage } from '../middleware/responseLanguage';
import { translateFields } from '../i18n/translateFields';
import { businessToday, monthKeys, reportRange, sqlBusinessTs } from '../utils/businessDate';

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

const aleBusinessTs = sqlBusinessTs(Prisma.sql`ale.date`);

// Sub-router untuk widget Aset Tetap (single comprehensive endpoint).
router.use('/fixed-assets', fixedAssetsRouter);

// GET /api/dashboard/metrics
router.get('/metrics', async (req, res) => {
  try {
    const cashAccounts = await systemAccounts.getAccounts('CASH');
    // Fetch actual balances for cash accounts
    const cashAccountRecords = await prisma.account.findMany({
      where: { id: { in: cashAccounts.map((a) => a.id) }, isGroup: false, isActive: true },
    });
    const cashBalance = cashAccountRecords.reduce((sum, acc) => sum + Number(acc.balance), 0);

    const [arMapping, inventoryValueResult, totalLiabilities, vendorDepositSum] = await Promise.all([
      systemAccounts.getAccount('AR'),
      prisma.account.aggregate({
        where: { accountNumber: { startsWith: '1.4.' }, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
      // Sum all LIABILITY account balances for total hutang
      prisma.account.aggregate({
        where: { rootType: 'LIABILITY' as any, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
      // Vendor deposit = sum of per-party balances (source of truth, not GL account
      // which can drift due to historical sign convention issues)
      prisma.party.aggregate({
        where: { isActive: true },
        _sum: { depositBalance: true },
      }),
    ]);

    const arAcc = await prisma.account.findUnique({ where: { id: arMapping.id }, select: { balance: true } });

    const range = dashboardRange(req, res, 0);
    if (!range) return;
    const { gte: start, lt: endBefore } = range;

    const [revEntries, expEntries] = await Promise.all([
      prisma.accountingLedgerEntry.aggregate({
        where: { date: { gte: start, lt: endBefore }, isCancelled: false, account: { rootType: 'REVENUE' as any } },
        _sum: { credit: true, debit: true },
      }),
      prisma.accountingLedgerEntry.aggregate({
        where: { date: { gte: start, lt: endBefore }, isCancelled: false, account: { rootType: 'EXPENSE' as any } },
        _sum: { credit: true, debit: true },
      }),
    ]);

    const netRevenue = Number(revEntries._sum?.credit || 0) - Number(revEntries._sum?.debit || 0);
    const netExpense = Number(expEntries._sum?.debit || 0) - Number(expEntries._sum?.credit || 0);
    const netProfit = netRevenue - netExpense;

    return res.json({
      cashBalance,
      accountsReceivable: Math.max(0, Number(arAcc?.balance || 0)),
      accountsPayable: Math.max(0, Number(totalLiabilities._sum?.balance || 0)),
      vendorDeposit: Math.max(0, Number(vendorDepositSum._sum?.depositBalance || 0)),
      // Real saldo (boleh negatif) — kalau negatif berarti ada anomali di
      // pencatatan stok dan harus muncul di dashboard supaya pemilik tahu,
      // bukan disembunyikan jadi 0.
      inventoryValue: Number(inventoryValueResult._sum?.balance || 0),
      netProfit,
    });
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/metrics error');
    return res.status(500).json({ error: 'Gagal mengambil metrik dashboard.' });
  }
});

// GET /api/dashboard/charts — revenue vs expense (month-grouped, default 6 months)
router.get('/charts', async (req, res) => {
  try {
    const range = dashboardRange(req, res, 5);
    if (!range) return;

    // Bucket by WIB business month; the offset is a bound parameter, hence GROUP BY 1.
    const rows = await prisma.$queryRaw<Array<{ month: string; pendapatan: bigint; beban: bigint }>>`
      SELECT
        to_char(date_trunc('month', ${aleBusinessTs}), 'YYYY-MM') AS month,
        COALESCE(SUM(CASE WHEN a."rootType" = 'REVENUE' THEN ale.credit - ale.debit ELSE 0 END), 0) AS pendapatan,
        COALESCE(SUM(CASE WHEN a."rootType" = 'EXPENSE' THEN ale.debit - ale.credit ELSE 0 END), 0) AS beban
      FROM accounting_ledger_entries ale
      JOIN accounts a ON ale.account_id = a.id
      WHERE ale.date >= ${range.gte}
        AND ale.date < ${range.lt}
        AND ale.is_cancelled = false
        AND a."rootType" IN ('REVENUE', 'EXPENSE')
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const locale = monthLocale(req);
    const months = monthKeys(range.startDay, range.endDay).map((key) => ({ key, name: monthLabel(key, locale) }));

    const rowMap = new Map(
      rows.map((r) => [r.month, { pendapatan: Math.max(0, Number(r.pendapatan)), beban: Math.max(0, Number(r.beban)) }])
    );

    const chartData = months.map((m) => ({
      name: m.name,
      pendapatan: rowMap.get(m.key)?.pendapatan ?? 0,
      beban: rowMap.get(m.key)?.beban ?? 0,
    }));

    return res.json(chartData);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/charts error');
    return res.status(500).json({ error: 'Gagal mengambil data chart.' });
  }
});

// GET /api/dashboard/top-customers — top 5 customers by total sales
router.get('/top-customers', async (req, res) => {
  try {
    const results = await prisma.salesInvoice.groupBy({
      by: ['partyId'],
      where: { status: { notIn: ['Draft', 'Cancelled'] } },
      _sum: { grandTotal: true },
      orderBy: { _sum: { grandTotal: 'desc' } },
      take: 5,
    });

    const partyIds = results.map((r) => r.partyId);
    const parties = await prisma.party.findMany({
      where: { id: { in: partyIds } },
      select: { id: true, name: true },
    });
    const partyMap = new Map(parties.map((p) => [p.id, p.name]));

    const data = results.map((r, i) => ({
      rank: i + 1,
      partyId: r.partyId,
      partyName: partyMap.get(r.partyId) || 'Unknown',
      total: Number(r._sum.grandTotal || 0),
    }));

    return res.json(data);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/top-customers error');
    return res.status(500).json({ error: 'Gagal mengambil data customer teratas.' });
  }
});

// GET /api/dashboard/overdue — overdue invoices
router.get('/overdue', async (req, res) => {
  try {
    const now = new Date();

    const [salesOverdue, purchaseOverdue] = await Promise.all([
      prisma.salesInvoice.findMany({
        where: {
          dueDate: { lt: now },
          outstanding: { gt: 0 },
          status: { notIn: ['Draft', 'Cancelled', 'Paid'] },
        },
        include: { customer: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
        take: 10,
      }),
      prisma.purchaseInvoice.findMany({
        where: {
          dueDate: { lt: now },
          outstanding: { gt: 0 },
          status: { notIn: ['Draft', 'Cancelled', 'Paid'] },
        },
        include: { supplier: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
        take: 10,
      }),
    ]);

    const data = [
      ...salesOverdue.map((inv) => ({
        type: 'sales' as const,
        invoiceNumber: inv.invoiceNumber,
        partyName: inv.customer.name,
        amount: Number(inv.outstanding),
        dueDate: inv.dueDate,
        daysOverdue: Math.ceil((now.getTime() - new Date(inv.dueDate!).getTime()) / (1000 * 60 * 60 * 24)),
      })),
      ...purchaseOverdue.map((inv) => ({
        type: 'purchase' as const,
        invoiceNumber: inv.invoiceNumber,
        partyName: inv.supplier.name,
        amount: Number(inv.outstanding),
        dueDate: inv.dueDate,
        daysOverdue: Math.ceil((now.getTime() - new Date(inv.dueDate!).getTime()) / (1000 * 60 * 60 * 24)),
      })),
    ]
      .sort((a, b) => b.daysOverdue - a.daysOverdue)
      .slice(0, 10);

    return res.json(data);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/overdue error');
    return res.status(500).json({ error: 'Gagal mengambil data invoice jatuh tempo.' });
  }
});

// GET /api/dashboard/upcoming-due — faktur penjualan/pembelian yang BELUM jatuh
// tempo tapi jatuh tempo dalam 14 hari ke depan (pelengkap /overdue).
router.get('/upcoming-due', async (_req, res) => {
  try {
    const now = new Date();
    const horizon = new Date(now.getTime() + 14 * 86400000);
    const where = {
      dueDate: { gte: now, lte: horizon },
      outstanding: { gt: 0 },
      status: { notIn: ['Draft', 'Cancelled', 'Paid'] as Array<'Draft' | 'Cancelled' | 'Paid'> },
    };
    const [sales, purchases] = await Promise.all([
      prisma.salesInvoice.findMany({ where, include: { customer: { select: { name: true } } }, orderBy: { dueDate: 'asc' }, take: 8 }),
      prisma.purchaseInvoice.findMany({ where, include: { supplier: { select: { name: true } } }, orderBy: { dueDate: 'asc' }, take: 8 }),
    ]);
    const daysLeft = (d: Date | null) => Math.max(0, Math.ceil((new Date(d!).getTime() - now.getTime()) / 86400000));
    const data = [
      ...sales.map((inv) => ({ type: 'sales' as const, invoiceNumber: inv.invoiceNumber, partyName: inv.customer.name, amount: Number(inv.outstanding), dueDate: inv.dueDate, daysLeft: daysLeft(inv.dueDate) })),
      ...purchases.map((inv) => ({ type: 'purchase' as const, invoiceNumber: inv.invoiceNumber, partyName: inv.supplier.name, amount: Number(inv.outstanding), dueDate: inv.dueDate, daysLeft: daysLeft(inv.dueDate) })),
    ]
      .sort((a, b) => a.daysLeft - b.daysLeft)
      .slice(0, 8);
    return res.json(data);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/upcoming-due error');
    return res.status(500).json({ error: 'Gagal mengambil invoice akan jatuh tempo.' });
  }
});

// GET /api/dashboard/expense-breakdown — expenses by category for period (default current month)
router.get('/expense-breakdown', async (req, res) => {
  try {
    const range = dashboardRange(req, res, 0);
    if (!range) return;

    const entries = await prisma.accountingLedgerEntry.groupBy({
      by: ['accountId'],
      where: {
        date: { gte: range.gte, lt: range.lt },
        isCancelled: false,
        account: { rootType: 'EXPENSE' as any },
      },
      _sum: { debit: true, credit: true },
    });

    const accountIds = entries.map((e) => e.accountId);
    const accounts = await prisma.account.findMany({
      where: { id: { in: accountIds } },
      select: { id: true, name: true, accountNumber: true },
    });
    const accountMap = new Map(accounts.map((a) => [a.id, a]));

    const data = entries
      .map((e) => {
        const acc = accountMap.get(e.accountId);
        const amount = Number(e._sum.debit || 0) - Number(e._sum.credit || 0);
        return {
          accountId: e.accountId,
          accountName: acc?.name || 'Unknown',
          accountNumber: acc?.accountNumber || '',
          amount: Math.max(0, amount),
        };
      })
      .filter((d) => d.amount > 0)
      .sort((a, b) => b.amount - a.amount);

    return res.json(data);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/expense-breakdown error');
    return res.status(500).json({ error: 'Gagal mengambil data breakdown beban.' });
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

// GET /api/dashboard/financial-ratios — key financial ratios
router.get('/financial-ratios', async (_req, res) => {
  try {
    const [currentAssets, currentLiabilities, totalAssets, totalLiabilities, totalEquity] = await Promise.all([
      prisma.account.aggregate({
        where: { rootType: 'ASSET' as any, accountNumber: { startsWith: '1.' }, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
      prisma.account.aggregate({
        where: { rootType: 'LIABILITY' as any, accountNumber: { startsWith: '2.' }, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
      prisma.account.aggregate({
        where: { rootType: 'ASSET' as any, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
      prisma.account.aggregate({
        where: { rootType: 'LIABILITY' as any, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
      prisma.account.aggregate({
        where: { rootType: 'EQUITY' as any, isGroup: false, isActive: true },
        _sum: { balance: true },
      }),
    ]);

    const ca = Number(currentAssets._sum?.balance || 0);
    const cl = Number(currentLiabilities._sum?.balance || 0);
    const ta = Number(totalAssets._sum?.balance || 0);
    const tl = Number(totalLiabilities._sum?.balance || 0);
    const te = Number(totalEquity._sum?.balance || 0);

    res.json({
      currentRatio: cl > 0 ? +(ca / cl).toFixed(2) : 0,
      debtToEquity: te > 0 ? +(tl / te).toFixed(2) : 0,
      debtToAsset: ta > 0 ? +(tl / ta).toFixed(2) : 0,
      totalAssets: ta,
      totalLiabilities: tl,
      totalEquity: te,
    });
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/financial-ratios error');
    res.status(500).json({ error: 'Gagal menghitung rasio keuangan.' });
  }
});

// GET /api/dashboard/monthly-profit — monthly profit trend (default 12 months, customizable via startDate/endDate)
router.get('/monthly-profit', async (req, res) => {
  try {
    const range = dashboardRange(req, res, 11);
    if (!range) return;

    const rows = await prisma.$queryRaw<Array<{ month: string; revenue: number; expense: number }>>`
      SELECT
        to_char(date_trunc('month', ${aleBusinessTs}), 'YYYY-MM') AS month,
        COALESCE(SUM(CASE WHEN a."rootType" = 'REVENUE' THEN ale.credit - ale.debit ELSE 0 END), 0) AS revenue,
        COALESCE(SUM(CASE WHEN a."rootType" = 'EXPENSE' THEN ale.debit - ale.credit ELSE 0 END), 0) AS expense
      FROM accounting_ledger_entries ale
      JOIN accounts a ON ale.account_id = a.id
      WHERE ale.date >= ${range.gte}
        AND ale.date < ${range.lt}
        AND ale.is_cancelled = false
        AND a."rootType" IN ('REVENUE', 'EXPENSE')
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const locale = monthLocale(req);
    const months = monthKeys(range.startDay, range.endDay).map((key) => ({ key, name: monthLabel(key, locale) }));

    const rowMap = new Map(
      rows.map((r) => [r.month, { revenue: Math.max(0, Number(r.revenue)), expense: Math.max(0, Number(r.expense)) }])
    );

    const data = months.map((m) => {
      const vals = rowMap.get(m.key);
      const revenue = vals?.revenue ?? 0;
      const expense = vals?.expense ?? 0;
      return { name: m.name, revenue, expense, profit: revenue - expense };
    });

    res.json(data);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/monthly-profit error');
    res.status(500).json({ error: 'Gagal mengambil data profit bulanan.' });
  }
});

// GET /api/dashboard/aging-summary — AP/AR aging summary
router.get('/aging-summary', async (req, res) => {
  try {
    const now = new Date();
    const aging = (invoices: Array<{ outstanding: any; dueDate: Date | null }>) => {
      const buckets = { current: 0, days30: 0, days60: 0, days90: 0, over90: 0 };
      for (const inv of invoices) {
        const amt = Number(inv.outstanding);
        if (!inv.dueDate || inv.dueDate >= now) { buckets.current += amt; continue; }
        const days = Math.ceil((now.getTime() - inv.dueDate.getTime()) / 86400000);
        if (days <= 30) buckets.days30 += amt;
        else if (days <= 60) buckets.days60 += amt;
        else if (days <= 90) buckets.days90 += amt;
        else buckets.over90 += amt;
      }
      return buckets;
    };

    const [salesInvoices, purchaseInvoices] = await Promise.all([
      prisma.salesInvoice.findMany({
        where: { outstanding: { gt: 0 }, status: { notIn: ['Draft', 'Cancelled'] } },
        select: { outstanding: true, dueDate: true },
      }),
      prisma.purchaseInvoice.findMany({
        where: { outstanding: { gt: 0 }, status: { notIn: ['Draft', 'Cancelled'] } },
        select: { outstanding: true, dueDate: true },
      }),
    ]);

    const arBuckets = aging(salesInvoices);
    const apBuckets = aging(purchaseInvoices);

    const lang = requestLanguage(req);
    const toBucketArray = (b: typeof arBuckets) => translateFields([
      { label: 'Belum JT', amount: b.current },
      { label: '1-30 hari', amount: b.days30 },
      { label: '31-60 hari', amount: b.days60 },
      { label: '61-90 hari', amount: b.days90 },
      { label: '>90 hari', amount: b.over90 },
    ], lang, ['label']);

    const totalReceivable = Object.values(arBuckets).reduce((s, v) => s + v, 0);
    const totalPayable = Object.values(apBuckets).reduce((s, v) => s + v, 0);

    res.json({
      receivable: toBucketArray(arBuckets),
      payable: toBucketArray(apBuckets),
      totalReceivable,
      totalPayable,
    });
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/aging-summary error');
    res.status(500).json({ error: 'Gagal mengambil data aging.' });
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

// GET /api/dashboard/top-vendors — top 5 vendor by purchase total
router.get('/top-vendors', async (_req, res) => {
  try {
    const results = await prisma.purchaseInvoice.groupBy({
      by: ['partyId'],
      where: { status: { notIn: ['Draft', 'Cancelled'] } },
      _sum: { grandTotal: true },
      orderBy: { _sum: { grandTotal: 'desc' } },
      take: 5,
    });

    const partyIds = results.map((r) => r.partyId);
    const parties = await prisma.party.findMany({
      where: { id: { in: partyIds } },
      select: { id: true, name: true },
    });
    const partyMap = new Map(parties.map((p) => [p.id, p.name]));

    const data = results.map((r, i) => ({
      rank: i + 1,
      partyId: r.partyId,
      partyName: partyMap.get(r.partyId) || 'Unknown',
      total: Number(r._sum.grandTotal || 0),
    }));

    return res.json(data);
  } catch (error) {
    logger.error({ error }, 'GET /dashboard/top-vendors error');
    return res.status(500).json({ error: 'Gagal mengambil data supplier teratas.' });
  }
});

export default router;
