import { Router } from 'express';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { computeBalanceSheet } from '../services/reports/balanceSheet';
import { computeProfitLoss } from '../services/reports/profitLoss';
import { computeCashFlow } from '../services/reports/cashFlow';
import { handleRouteError } from '../utils/errors';
import { logger } from '../lib/logger';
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
import { asOfBound, businessToday, reportRange } from '../utils/businessDate';
import { agingAsOf } from '../services/reports/agingAsOf';
import { agingReportView, agingSideOf, inAgingSnapshot } from '../services/reports/agingViews';
import { requestLanguage } from '../middleware/responseLanguage';
import { DEFAULT_LANGUAGE } from '../utils/language';
import { firstString } from '../utils/listQuery';
import { sendExcel } from '../services/exports/excelFile';
import { ledgerBookExport } from '../services/exports/ledgerBookExport';
import inventoryLedgerRouter from './reports/inventoryLedger';
import operationalRouter from './reports/operational';
import purchasingReportRouter from './reports/purchasing';

const router = Router();

// Operational reports (HPP, payable/receivable schedule, daily) live in
// reports/operational.ts to keep this file scannable.
router.use(operationalRouter);
router.use(purchasingReportRouter);
router.use(inventoryLedgerRouter);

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
// From the ledger, opening and closing cash included: services/reports/cashFlow.ts (E2-R20).
router.get('/cash-flow', async (req, res) => {
  // Default: 1 Jan of the current business year through today.
  const today = businessToday();
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const parsed = reportRange(req.query, { start: yearStart, end: today });
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    return res.json(await computeCashFlow(prisma, { start: parsed.startDay ?? yearStart, end: parsed.endDay ?? today }));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/cash-flow', 'Gagal membuat laporan arus kas.');
  }
});

// GET /api/reports/aging?type=Customer|Supplier&asOf=YYYY-MM-DD (default today): per party id, rebuilt
// as of the end of that business day and tied to the GL (services/reports/agingAsOf.ts, E2-R18).
router.get('/aging', async (req, res) => {
  const asOf = asOfBound(req.query.asOf ?? req.query.date);
  if (!asOf.ok) return res.status(400).json({ error: asOf.error });
  const side = agingSideOf(req.query.type);

  try {
    const report = await inAgingSnapshot(prisma, (tx) => agingAsOf(tx, side, asOf.day));
    return res.json(agingReportView(report, requestLanguage(req)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/aging', 'Gagal membuat laporan umur piutang dan hutang.');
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

// GET /api/reports/ledger-book/export — the whole ledger book over the range as an Excel file, without a
// row limit (finding 73). `search` = part of an account name or number, as on the page.
router.get('/ledger-book/export', async (req, res) => {
  const parsed = reportRange(req.query, {});
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  try {
    const range = { start: parsed.startDay, end: parsed.endDay };
    return await sendExcel(res, prisma, ledgerBookExport(range, firstString(req.query.search) ?? '', requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reports/ledger-book/export', 'Gagal mengekspor data.');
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
