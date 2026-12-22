// Operational reports (HPP, payable/receivable schedules, daily). Mounted by reports.ts under
// /api/reports, which requires the reports permission in index.ts.
import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { systemAccounts } from '../../services/systemAccounts';
import { buildStockSnapshot } from '../../services/stockSnapshot';
import { postedSalesCost, type CostRange } from '../../services/reports/postedSalesCost';
import { hppResponse, profitabilityResponse } from '../../services/reports/postedSalesCostResponse';
import { productionRunCostsInRange } from '../../services/reports/productionCostSummary';
import { productionCostSummaryResponse } from '../../services/reports/productionCostSummaryResponse';
import { buildDailyVendorDeposits } from '../../services/vendorDepositList';
import { isInflowPaymentType } from '../../services/paymentList';
import { translateMessage } from '../../i18n/translateMessage';
import { requestLanguage } from '../../middleware/responseLanguage';
import { asOfBound, businessDayRange, businessToday, reportRange } from '../../utils/businessDate';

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

// GET /api/reports/payable-schedule — hutang jatuh tempo & jadwal pembayaran
router.get('/payable-schedule', async (req, res) => {
  try {
    const invoices = await prisma.purchaseInvoice.findMany({
      where: {
        outstanding: { gt: 0 },
        status: { notIn: ['Draft', 'Cancelled'] },
      },
      include: {
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { dueDate: 'asc' },
    });

    const now = new Date();
    const data = invoices.map((inv) => {
      const daysUntilDue = inv.dueDate
        ? Math.ceil((inv.dueDate.getTime() - now.getTime()) / 86400000)
        : null;
      return {
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        supplierName: inv.supplier.name,
        supplierId: inv.supplier.id,
        date: inv.date,
        dueDate: inv.dueDate,
        grandTotal: Number(inv.grandTotal),
        outstanding: Number(inv.outstanding),
        daysUntilDue,
        status: !inv.dueDate ? 'no_due_date'
          : daysUntilDue! < 0 ? 'overdue'
          : daysUntilDue! <= 7 ? 'due_soon'
          : 'on_track',
      };
    });

    const totalOutstanding = data.reduce((s, i) => s + i.outstanding, 0);
    const overdueAmount = data.filter((i) => i.status === 'overdue').reduce((s, i) => s + i.outstanding, 0);
    const dueSoonAmount = data.filter((i) => i.status === 'due_soon').reduce((s, i) => s + i.outstanding, 0);

    res.json({
      invoices: data,
      summary: { totalOutstanding, overdueAmount, dueSoonAmount, totalInvoices: data.length },
    });
  } catch (error) {
    logger.error({ error }, 'GET /reports/payable-schedule error');
    res.status(500).json({ error: 'Gagal mengambil jadwal hutang.' });
  }
});

// GET /api/reports/receivable-schedule — piutang jatuh tempo
router.get('/receivable-schedule', async (req, res) => {
  try {
    const invoices = await prisma.salesInvoice.findMany({
      where: {
        outstanding: { gt: 0 },
        status: { notIn: ['Draft', 'Cancelled'] },
      },
      include: {
        customer: { select: { id: true, name: true } },
      },
      orderBy: { dueDate: 'asc' },
    });

    const now = new Date();
    const data = invoices.map((inv) => {
      const daysUntilDue = inv.dueDate
        ? Math.ceil((inv.dueDate.getTime() - now.getTime()) / 86400000)
        : null;
      return {
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        customerName: inv.customer.name,
        customerId: inv.customer.id,
        date: inv.date,
        dueDate: inv.dueDate,
        grandTotal: Number(inv.grandTotal),
        outstanding: Number(inv.outstanding),
        daysUntilDue,
        status: !inv.dueDate ? 'no_due_date'
          : daysUntilDue! < 0 ? 'overdue'
          : daysUntilDue! <= 7 ? 'due_soon'
          : 'on_track',
      };
    });

    const totalOutstanding = data.reduce((s, i) => s + i.outstanding, 0);
    const overdueAmount = data.filter((i) => i.status === 'overdue').reduce((s, i) => s + i.outstanding, 0);

    res.json({
      invoices: data,
      summary: { totalOutstanding, overdueAmount, totalInvoices: data.length },
    });
  } catch (error) {
    logger.error({ error }, 'GET /reports/receivable-schedule error');
    res.status(500).json({ error: 'Gagal mengambil jadwal piutang.' });
  }
});

// GET /api/reports/daily — consolidated daily activity report
router.get('/daily', async (req, res) => {
  // One WIB business day (default today); dayEnd is its last instant, for aging.
  const asOf = asOfBound(req.query.date);
  if (!asOf.ok) return res.status(400).json({ error: asOf.error });
  const dateStr = asOf.day;
  const dayRange = businessDayRange(dateStr);
  const dayEnd = new Date(dayRange.lt.getTime() - 1);

  try {
    const activeStatus = { notIn: ['Draft' as const, 'Cancelled' as const] };

    const [
      salesInvoices,
      purchaseInvoices,
      productionRuns,
      paymentsData,
      manualJournals,
      arInvoices,
      apInvoices,
      vendorDepositPayments,
    ] = await Promise.all([
      prisma.salesInvoice.findMany({
        where: { date: dayRange, status: activeStatus },
        include: {
          customer: { select: { name: true } },
          items: { select: { itemName: true, quantity: true, unit: true, amount: true } },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.purchaseInvoice.findMany({
        where: { date: dayRange, status: activeStatus },
        include: {
          supplier: { select: { name: true } },
          items: { select: { itemName: true, quantity: true, unit: true, amount: true } },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.productionRun.findMany({
        where: { date: dayRange, isCancelled: false },
        include: {
          items: { include: { item: { select: { name: true, unit: true } } } },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.payment.findMany({
        where: { date: dayRange, status: 'Submitted' },
        include: {
          party: { select: { name: true } },
          account: { select: { name: true, accountNumber: true } },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.journalEntry.count({
        where: { date: dayRange, status: 'Submitted' },
      }),
      // Outstanding AR and AP as of end of day.
      prisma.salesInvoice.findMany({
        where: { outstanding: { gt: 0 }, status: activeStatus },
        include: { customer: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
      }),
      prisma.purchaseInvoice.findMany({
        where: { outstanding: { gt: 0 }, status: activeStatus },
        include: { supplier: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
      }),
      // Supplier deposits: cancelled applications no longer use the deposit; refunds do.
      prisma.payment.findMany({
        where: { paymentType: 'VendorDeposit', status: 'Submitted' },
        include: {
          party: { select: { name: true } },
          depositApplications: { where: { isCancelled: false }, select: { appliedAmount: true } },
        },
        orderBy: { date: 'desc' },
      }),
    ]);

    // Cash/bank balances
    const cashAccountsMapped = await systemAccounts.getAccounts('CASH');
    const cashAccountIds = cashAccountsMapped.map((a) => a.id);
    const cashAccountRows = cashAccountIds.length > 0
      ? await prisma.account.findMany({
          where: { id: { in: cashAccountIds } },
          select: { id: true, name: true, accountNumber: true, balance: true },
        })
      : [];
    const cashBalances = cashAccountRows.map((a) => ({
      accountName: a.name,
      accountNumber: a.accountNumber,
      balance: Number(a.balance),
    }));

    const sales = {
      invoices: salesInvoices.map((si) => ({
        invoiceNumber: si.invoiceNumber,
        customerName: si.customer?.name || '—',
        items: si.items.map((it) => ({ itemName: it.itemName, quantity: Number(it.quantity), unit: it.unit, amount: Number(it.amount) })),
        totalQty: si.items.reduce((s, it) => s + Number(it.quantity), 0),
        grandTotal: Number(si.grandTotal),
        outstanding: Number(si.outstanding),
      })),
      summary: {
        count: salesInvoices.length,
        totalRevenue: salesInvoices.reduce((s, si) => s + Number(si.grandTotal), 0),
        totalNewReceivables: salesInvoices.reduce((s, si) => s + Number(si.outstanding), 0),
        totalQty: salesInvoices.reduce((s, si) => s + si.items.reduce((ss, it) => ss + Number(it.quantity), 0), 0),
      },
    };

    const purchases = {
      invoices: purchaseInvoices.map((pi) => ({
        invoiceNumber: pi.invoiceNumber,
        supplierName: pi.supplier?.name || '—',
        items: pi.items.map((it) => ({ itemName: it.itemName, quantity: Number(it.quantity), unit: it.unit, amount: Number(it.amount) })),
        totalQty: pi.items.reduce((s, it) => s + Number(it.quantity), 0),
        grandTotal: Number(pi.grandTotal),
        outstanding: Number(pi.outstanding),
      })),
      summary: {
        count: purchaseInvoices.length,
        totalSpend: purchaseInvoices.reduce((s, pi) => s + Number(pi.grandTotal), 0),
        totalNewPayables: purchaseInvoices.reduce((s, pi) => s + Number(pi.outstanding), 0),
        totalQty: purchaseInvoices.reduce((s, pi) => s + pi.items.reduce((ss, it) => ss + Number(it.quantity), 0), 0),
      },
    };

    const production = {
      runs: productionRuns.map((pr) => {
        const inputs = pr.items.filter((i) => i.lineType === 'Input');
        const outputs = pr.items.filter((i) => i.lineType === 'Output');
        return {
          runNumber: pr.runNumber,
          date: pr.date,
          inputs: inputs.map((i) => ({ itemName: i.item.name, quantity: Number(i.quantity), unit: i.item.unit })),
          outputs: outputs.map((i) => ({ itemName: i.item.name, quantity: Number(i.quantity), unit: i.item.unit, isByProduct: i.isByProduct })),
          yieldPct: pr.yieldPct ? Number(pr.yieldPct) : null,
        };
      }),
      summary: {
        totalRuns: productionRuns.length,
        totalInputKg: productionRuns.reduce((s, pr) =>
          s + pr.items.filter((i) => i.lineType === 'Input').reduce((ss, i) => ss + Number(i.quantity), 0), 0),
        totalOutputKg: productionRuns.reduce((s, pr) =>
          s + pr.items.filter((i) => i.lineType === 'Output').reduce((ss, i) => ss + Number(i.quantity), 0), 0),
        avgYield: productionRuns.length > 0
          ? +(productionRuns.reduce((s, pr) => s + Number(pr.yieldPct || 0), 0) / productionRuns.length).toFixed(1)
          : 0,
      },
    };

    // Payments on a cash/bank account move cash: in per INFLOW_PAYMENT_TYPES, every other type out
    // (refunds included). A deposit credit (a return's credit or an overpaid Receive / Pay) sits on the
    // deposit account without cash and is left out, the rule of the cash & bank ledger
    // (paymentOnCashAccountSql); with no CASH mapping every payment counts, as before.
    const cashPrefixes = await systemAccounts.getCashAccountNumbers();
    const cashPayments = cashPrefixes.length === 0
      ? paymentsData
      : paymentsData.filter((p) => cashPrefixes.some((prefix) => (p.account?.accountNumber ?? '').startsWith(prefix)));
    const paymentsIn = cashPayments.filter((p) => isInflowPaymentType(p.paymentType));
    const paymentsOut = cashPayments.filter((p) => !isInflowPaymentType(p.paymentType));
    const finance = {
      paymentsIn: paymentsIn.map((p) => ({
        paymentNumber: p.paymentNumber,
        partyName: p.party?.name || '—',
        amount: Number(p.amount),
        accountName: p.account?.name || '—',
      })),
      paymentsOut: paymentsOut.map((p) => ({
        paymentNumber: p.paymentNumber,
        partyName: p.party?.name || '—',
        amount: Number(p.amount),
        accountName: p.account?.name || '—',
      })),
      manualJournals,
      cashBankBalances: cashBalances,
      summary: {
        totalIn: paymentsIn.reduce((s, p) => s + Number(p.amount), 0),
        totalOut: paymentsOut.reduce((s, p) => s + Number(p.amount), 0),
        netCashFlow: paymentsIn.reduce((s, p) => s + Number(p.amount), 0) - paymentsOut.reduce((s, p) => s + Number(p.amount), 0),
      },
    };

    // Receivables aging
    const agingBucket = (dueDate: Date | null, refDate: Date) => {
      if (!dueDate) return 'current';
      const diff = Math.floor((refDate.getTime() - dueDate.getTime()) / 86400000);
      if (diff <= 0) return 'current';
      if (diff <= 30) return 'd1_30';
      if (diff <= 60) return 'd31_60';
      if (diff <= 90) return 'd61_90';
      return 'd91_plus';
    };

    const arByCustomer = new Map<string, { customerName: string; current: number; d1_30: number; d31_60: number; d61_90: number; d91_plus: number; total: number }>();
    for (const inv of arInvoices) {
      const name = inv.customer?.name || '—';
      const entry = arByCustomer.get(name) || { customerName: name, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, total: 0 };
      const bucket = agingBucket(inv.dueDate, dayEnd);
      const amt = Number(inv.outstanding);
      entry[bucket] += amt;
      entry.total += amt;
      arByCustomer.set(name, entry);
    }
    const receivables = {
      byCustomer: [...arByCustomer.values()].sort((a, b) => b.total - a.total),
      summary: {
        totalOutstanding: arInvoices.reduce((s, i) => s + Number(i.outstanding), 0),
        totalOverdue: arInvoices.filter((i) => i.dueDate && i.dueDate < dayEnd).reduce((s, i) => s + Number(i.outstanding), 0),
        totalCustomers: arByCustomer.size,
      },
    };

    // Payables aging
    const apBySupplier = new Map<string, { supplierName: string; current: number; d1_30: number; d31_60: number; d61_90: number; d91_plus: number; total: number }>();
    for (const inv of apInvoices) {
      const name = inv.supplier?.name || '—';
      const entry = apBySupplier.get(name) || { supplierName: name, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, total: 0 };
      const bucket = agingBucket(inv.dueDate, dayEnd);
      const amt = Number(inv.outstanding);
      entry[bucket] += amt;
      entry.total += amt;
      apBySupplier.set(name, entry);
    }
    const payables = {
      bySupplier: [...apBySupplier.values()].sort((a, b) => b.total - a.total),
      summary: {
        totalOutstanding: apInvoices.reduce((s, i) => s + Number(i.outstanding), 0),
        totalOverdue: apInvoices.filter((i) => i.dueDate && i.dueDate < dayEnd).reduce((s, i) => s + Number(i.outstanding), 0),
        totalSuppliers: apBySupplier.size,
      },
    };

    const vendorDeposits = buildDailyVendorDeposits(vendorDepositPayments);

    // Stock snapshot per warehouse as of end of day.
    const snapshot = await buildStockSnapshot(dateStr);
    const stock = {
      asOfDate: snapshot.asOfDate,
      valuationNote: translateMessage(snapshot.valuationNote, requestLanguage(req) ?? 'id'),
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
      finance,
      receivables,
      payables,
      vendorDeposits,
      stock,
    });
  } catch (error) {
    logger.error({ error }, 'GET /reports/daily error');
    return res.status(500).json({ error: 'Gagal mengambil laporan harian.' });
  }
});

export default router;
