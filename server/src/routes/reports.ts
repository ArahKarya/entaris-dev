import { Router } from 'express';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { systemAccounts } from '../services/systemAccounts';
import { computeBalanceSheet } from '../services/reports/balanceSheet';
import { computeProfitLoss } from '../services/reports/profitLoss';
import { handleRouteError } from '../utils/errors';
import { logger } from '../lib/logger';
import { compareAccountNumber } from '../utils/accountSort';
import { computeTrialBalance } from '../services/reports/trialBalance';
import {
  LEDGER_BOOK_ACCOUNT_LIMIT,
  LEDGER_BOOK_ACCOUNT_MAX,
  LEDGER_BOOK_LINE_LIMIT,
  LEDGER_BOOK_LINE_MAX,
  LEDGER_DETAIL_LIMIT,
  computeLedgerBook,
  computeLedgerDetail,
  cursorParam,
  parsePageLimit,
} from '../services/reports/ledgerBook';
import { LEDGER_PAGE_MAX } from '../services/ledger/ledgerQueries';
import { handleRouteError } from '../utils/errors';
import { sumMoney } from '../utils/moneySum';
import Decimal from 'decimal.js';
import { asOfBound, businessToday, reportRange } from '../utils/businessDate';
import { handleRouteError } from '../utils/errors';
import operationalRouter from './reports/operational';
import purchasingReportRouter from './reports/purchasing';

const router = Router();

// Operational reports (HPP, payable/receivable schedule, daily) live in
// reports/operational.ts to keep this file scannable.
router.use(operationalRouter);
router.use(purchasingReportRouter);

// GET /api/reports/trial-balance
router.get('/trial-balance', async (req, res) => {
  // Inclusive business days -> half-open [start 00:00, end+1 00:00) WIB.
  // { rows, totals, balanced }: opening / movement / closing per account, totals over all rows.
  const parsed = reportRange(req.query, {});
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    return res.json(await computeTrialBalance(prisma, { start: parsed.startDay, end: parsed.endDay }));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/trial-balance', 'Gagal membuat laporan neraca saldo.');
  }
});

// GET /api/reports/profit-loss
// Multi-step statement (gross, operating, before-tax and net profit) by report group, plus the legacy
// revenue/expense trees: services/reports/profitLoss.ts.
router.get('/profit-loss', async (req, res) => {
  const parsed = reportRange(req.query, {});
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    return res.json(await computeProfitLoss(prisma, { start: parsed.startDay, end: parsed.endDay }));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/profit-loss', 'Gagal membuat laporan laba rugi.');
  }
});

// GET /api/reports/balance-sheet
// Equity split into current-year profit and retained earnings, assets and liabilities grouped current /
// non-current: services/reports/balanceSheet.ts.
router.get('/balance-sheet', async (req, res) => {
  // As of the end of the business day (default today): everything before the next day's 00:00 WIB.
  const asOf = asOfBound(req.query.date);
  if (!asOf.ok) return res.status(400).json({ error: asOf.error });

  try {
    return res.json(await computeBalanceSheet(prisma, { day: asOf.day }));
  } catch (error) {
    // A day the ledger queries reject (2026-02-30 passes asOfBound) is a 400 REPORT_DAY_INVALID.
    return handleRouteError(res, error, 'GET /reports/balance-sheet', 'Gagal membuat laporan neraca.');
  }
});

// GET /api/reports/cash-flow
router.get('/cash-flow', async (req, res) => {
  // Default: 1 Jan of the current business year through today.
  const today = businessToday();
  const parsed = reportRange(req.query, { start: `${today.slice(0, 4)}-01-01`, end: today });
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  const { gte: start, lt: endBefore } = parsed.range;

  try {
    const cashAccounts = await systemAccounts.getAccounts('CASH');
    const cashAccountIds = cashAccounts.map((a) => a.id);

    const cashEntries = await prisma.accountingLedgerEntry.findMany({
      where: { accountId: { in: cashAccountIds }, date: { gte: start, lt: endBefore }, isCancelled: false },
      take: 50000,
    });

    const refIds = [...new Set(cashEntries.map((e) => e.referenceId).filter((id): id is string => !!id))];

    const offsettingEntries = await prisma.accountingLedgerEntry.findMany({
      where: { referenceId: { in: refIds }, accountId: { notIn: cashAccountIds }, isCancelled: false },
      include: { account: { select: { name: true, rootType: true, accountNumber: true } } },
      take: 50000,
    });

    let operating = 0;
    let investing = 0;
    let financing = 0;
    const operatingDetails: any[] = [];
    const investingDetails: any[] = [];
    const financingDetails: any[] = [];

    const arAccount = await systemAccounts.getAccount('AR');
    const apAccount = await systemAccounts.getAccount('AP');

    offsettingEntries.forEach((ent) => {
      const amount = Number(ent.credit) - Number(ent.debit);
      const rootType = ent.account.rootType as string;
      const accNum = ent.account.accountNumber;

      if (rootType === 'REVENUE' || rootType === 'EXPENSE' || accNum.startsWith(arAccount.accountNumber) || accNum.startsWith(apAccount.accountNumber)) {
        operating += amount;
        operatingDetails.push({ name: ent.account.name, amount });
      } else if (accNum.startsWith('1.6') || accNum.startsWith('1.7')) {
        investing += amount;
        investingDetails.push({ name: ent.account.name, amount });
      } else if (rootType === 'EQUITY' || accNum.startsWith('2.3')) {
        financing += amount;
        financingDetails.push({ name: ent.account.name, amount });
      } else {
        operating += amount;
        operatingDetails.push({ name: ent.account.name, amount });
      }
    });

    return res.json({
      operating,
      investing,
      financing,
      netChange: operating + investing + financing,
      details: { operating: operatingDetails, investing: investingDetails, financing: financingDetails },
    });
  } catch (error) {
    logger.error({ error }, 'GET /reports/cash-flow error');
    return res.status(500).json({ error: 'Gagal membuat laporan arus kas.' });
  }
});

// GET /api/reports/aging
router.get('/aging', async (req, res) => {
  const type = (req.query.type as string) === 'Supplier' ? 'Supplier' : 'Customer';
  const targetDate = new Date();

  try {
    let invoices: any[];
    if (type === 'Customer') {
      invoices = await prisma.salesInvoice.findMany({
        where: { status: { in: ['Submitted', 'PartiallyPaid', 'Overdue'] } },
        include: { customer: { select: { name: true } } },
        orderBy: { date: 'asc' },
        take: 10000,
      });
    } else {
      invoices = await prisma.purchaseInvoice.findMany({
        where: { status: { in: ['Submitted', 'PartiallyPaid', 'Overdue'] } },
        include: { supplier: { select: { name: true } } },
        orderBy: { date: 'asc' },
        take: 10000,
      });
    }

    const aging: Record<string, { current: number; 1: number; 31: number; 61: number; 91: number; total: number }> = {};

    invoices.forEach((inv: any) => {
      const partyName = type === 'Customer' ? inv.customer.name : inv.supplier.name;
      const dueDate = inv.dueDate ? new Date(inv.dueDate) : new Date(inv.date);
      const diffDays = Math.ceil((targetDate.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
      const amt = Number(inv.outstanding);

      if (!aging[partyName]) {
        aging[partyName] = { current: 0, 1: 0, 31: 0, 61: 0, 91: 0, total: 0 };
      }

      aging[partyName].total += amt;
      if (diffDays <= 0) aging[partyName].current += amt;
      else if (diffDays <= 30) aging[partyName][1] += amt;
      else if (diffDays <= 60) aging[partyName][31] += amt;
      else if (diffDays <= 90) aging[partyName][61] += amt;
      else aging[partyName][91] += amt;
    });

    return res.json(Object.entries(aging).map(([name, data]) => ({ name, ...data })));
  } catch (error) {
    logger.error({ error }, 'GET /reports/aging error');
    return res.status(500).json({ error: 'Gagal membuat laporan aging.' });
  }
});

// GET /api/reports/ledger-detail — one account's ledger page (E2-R17, G-46): opening balance before
// startDate, lines in (date, created_at, id) order with a running balance, closing at endDate;
// `limit` lines per page (default 500), `cursor` = the previous page's nextCursor.
router.get('/ledger-detail', async (req, res) => {
  const { accountId } = req.query;

  if (!accountId || typeof accountId !== 'string') {
    return res.status(400).json({ error: 'Parameter accountId wajib diisi.' });
  }

  // Inclusive business days -> half-open [start 00:00, end+1 00:00) WIB.
  const parsed = reportRange(req.query, {});
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    const page = {
      cursor: cursorParam(req.query.cursor),
      limit: parsePageLimit(req.query.limit, LEDGER_DETAIL_LIMIT, LEDGER_PAGE_MAX),
    };
    const detail = await computeLedgerDetail(prisma, accountId, { start: parsed.startDay, end: parsed.endDay }, page);
    if (!detail) return res.status(404).json({ error: 'Akun tidak ditemukan.' });
    return res.json(detail);
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/ledger-detail', 'Gagal mengambil detail buku besar.');
  }
});

// GET /api/reports/ledger-book — every account with an opening balance or a line in the range,
// group and inactive ones included (G-47), `accountLimit` accounts per page with their first
// `lineLimit` lines (G-68); { accounts, truncated, nextAccountCursor }.
router.get('/ledger-book', async (req, res) => {
  const parsed = reportRange(req.query, {});
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    const page = {
      accountCursor: cursorParam(req.query.accountCursor),
      accountLimit: parsePageLimit(req.query.accountLimit, LEDGER_BOOK_ACCOUNT_LIMIT, LEDGER_BOOK_ACCOUNT_MAX),
      lineLimit: parsePageLimit(req.query.lineLimit, LEDGER_BOOK_LINE_LIMIT, LEDGER_BOOK_LINE_MAX),
    };
    // One snapshot for the trial totals and the page lines (three statements).
    const book = await prisma.$transaction(
      (tx) => computeLedgerBook(tx, { start: parsed.startDay, end: parsed.endDay }, page),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return res.json(book);
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/ledger-book', 'Gagal mengambil data buku besar.');
  }
});

// POST /api/reports/export — export to Excel
router.post('/export', async (req, res) => {
  const { filename, data } = req.body;
  if (!data || !Array.isArray(data)) {
    return res.status(400).json({ error: 'Data tidak valid untuk ekspor.' });
  }
  if (data.length > 50000) {
    return res.status(400).json({ error: 'Data terlalu banyak untuk ekspor (maks. 50.000 baris).' });
  }

  try {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Report');

    // Add headers from first data row keys
    if (data.length > 0) {
      worksheet.columns = Object.keys(data[0]).map((key) => ({
        header: key,
        key,
        width: 20,
      }));
    }

    // Add rows
    data.forEach((row: Record<string, unknown>) => worksheet.addRow(row));

    // Style header row
    worksheet.getRow(1).font = { bold: true };

    const buffer = await workbook.xlsx.writeBuffer();

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const safeName = (filename || 'report').replace(/[^\w\-.]/g, '_').slice(0, 100);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
    return res.send(Buffer.from(buffer));
  } catch (error) {
    logger.error({ error }, 'POST /reports/export error');
    return res.status(500).json({ error: 'Gagal ekspor ke Excel.' });
  }
});

export default router;
