import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { humanOnlyWhen } from '../middleware/humanOnly';
import { validateBody } from '../utils/validate';
import { CancelReasonSchema, CreatePaymentSchema } from '../utils/schemas';
import { cancelTrail } from '../utils/cancelClaim';
import { handleRouteError } from '../utils/errors';
import { logger } from '../lib/logger';
import { systemAccounts } from '../services/systemAccounts';
import { submitPaymentInTx } from '../services/paymentSubmit';
import { cancelPaymentInTx } from '../services/paymentCancel';
import { decidePaymentRestInTx, cancelRestDecisionInTx } from '../services/paymentRest';
import { listPaymentRests, parseRestQuery } from '../services/paymentRestList';
import { RestDecisionSchema } from '../services/paymentRestSchema';
import { hasCap } from '../services/permissionService';
import { netOfRefundRows, withAllocationInvoiceNumbers } from '../services/paymentAllocationDetail';
import { refundableViewOf } from '../services/paymentRefund';
import { parseListPaging, parseSort } from '../utils/listQuery';
import { sendExcel } from '../services/exports/excelFile';
import { cashLedgerExport } from '../services/exports/listExports';
import { requestLanguage } from '../middleware/responseLanguage';
import { DEFAULT_LANGUAGE } from '../utils/language';
import { buildPaymentWhere } from '../services/paymentWhere';
import {
  buildCashLedgerFilter,
  CASH_LEDGER_SORT_FIELDS,
  DEFAULT_CASH_LEDGER_SORT,
  listCashLedger,
  summarizeCashLedgerQuery,
} from '../services/paymentList';

const router = Router();

// GET /api/payments — newest first. Query: page, limit (default 50, ≤200), partyId, paymentType, status,
// search (payment or reference number); without a filter every payment, as before.
router.get('/', async (req, res) => {
  try {
    const filter = buildPaymentWhere(req.query as Record<string, unknown>);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const { page = '1', limit = '50' } = req.query;
    const take = Math.min(Number(limit) || 50, 200);
    const skip = (Number(page) - 1) * take;

    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        include: { party: true, splits: { include: { account: true } } },
        orderBy: [{ date: 'desc' }, { id: 'desc' }], // many payments share a day; the id keeps pages stable
        skip,
        take,
      }),
      prisma.payment.count({ where }),
    ]);

    return res.json({ data: payments, total, page: Number(page), limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /payments error');
    return res.status(500).json({ error: 'Gagal mengambil data pembayaran.' });
  }
});

// GET /api/payments/cash-journals — journal entries affecting cash/bank accounts (not already linked to payments)
router.get('/cash-journals', async (_req, res) => {
  try {
    // Journal items on an account mapped to CASH (by id, E2-R19) that aren't linked to payments
    const cashAccountIds = await systemAccounts.getCashAccountIds(prisma);
    const cashItems = await prisma.journalItem.findMany({
      where: {
        accountId: { in: cashAccountIds },
        journalEntry: {
          status: { not: 'Cancelled' },
          // Exclude journals linked to payments (they start with JV-PAY)
          entryNumber: { not: { startsWith: 'JV-PAY' } },
        },
      },
      include: {
        journalEntry: true,
        account: true,
      },
      orderBy: { journalEntry: { date: 'desc' } },
      take: 100,
    });

    // Resolve party names for items with partyId
    const partyIds = [...new Set(cashItems.map((i) => i.partyId).filter((id): id is string => id != null))];
    const parties = partyIds.length > 0
      ? await prisma.party.findMany({ where: { id: { in: partyIds } }, select: { id: true, name: true } })
      : [];
    const partyMap = new Map(parties.map((p) => [p.id, p.name]));

    const data = cashItems.map((item) => ({
      id: item.id,
      journalEntryId: item.journalEntryId,
      date: item.journalEntry.date,
      entryNumber: item.journalEntry.entryNumber,
      narration: item.journalEntry.narration,
      partyName: item.partyId ? partyMap.get(item.partyId) ?? null : null,
      amount: Number(item.credit) > 0 ? Number(item.credit) : Number(item.debit),
      isCredit: Number(item.credit) > 0,
      status: item.journalEntry.status,
    }));

    return res.json({ data });
  } catch (error) {
    logger.error({ error }, 'GET /payments/cash-journals error');
    return res.status(500).json({ error: 'Gagal mengambil data jurnal kas.' });
  }
});

// GET /api/payments/ledger — "Transaksi Kas & Bank" list: payments and
// cash-affecting journal lines as one server-paginated list (see
// services/paymentList). Query: page, limit (≤500), search, type, direction,
// status, partyId, accountId, startDate, endDate (YYYY-MM-DD),
// sort (date | number | party | amount, "-" = descending).
// → { data, total, page, limit }. GET / and /cash-journals stay unchanged.
router.get('/ledger', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 500 });
    const parsed = buildCashLedgerFilter(query);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const sort = parseSort(query.sort, CASH_LEDGER_SORT_FIELDS, DEFAULT_CASH_LEDGER_SORT);
    const { rows, total } = await listCashLedger(prisma, parsed.filter, sort, { skip, take });
    return res.json({ data: rows, total, page, limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /payments/ledger error');
    return res.status(500).json({ error: 'Gagal mengambil data transaksi kas & bank.' });
  }
});

// Excel file of every row matching the filters of the list, built here without a row limit (finding 73).
router.get('/ledger/export', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const parsed = buildCashLedgerFilter(query);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const sort = parseSort(query.sort, CASH_LEDGER_SORT_FIELDS, DEFAULT_CASH_LEDGER_SORT);
    return await sendExcel(res, prisma, cashLedgerExport(parsed.filter, sort, requestLanguage(req) ?? DEFAULT_LANGUAGE));
  } catch (error) {
    return handleRouteError(res, error, 'GET /payments/ledger/export', 'Gagal mengekspor data.');
  }
});

// GET /api/payments/ledger/summary — KPI totals (count, money in/out, net) for
// the same filters as /ledger. Declared before /:id.
router.get('/ledger/summary', async (req, res) => {
  try {
    const parsed = buildCashLedgerFilter(req.query as Record<string, unknown>);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    return res.json(await summarizeCashLedgerQuery(prisma, parsed.filter));
  } catch (error) {
    logger.error({ error }, 'GET /payments/ledger/summary error');
    return res.status(500).json({ error: 'Gagal menghitung ringkasan transaksi kas & bank.' });
  }
});

// GET /api/payments/rests: overpayments. status=open (default): the rests that wait for a decision;
// status=decided: the decisions in force. Query: page, limit (≤100), search, side (sales | purchase).
router.get('/rests', async (req, res) => {
  try {
    const parsed = parseRestQuery(req.query as Record<string, unknown>);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    return res.json(await listPaymentRests(prisma, parsed.query));
  } catch (error) {
    return handleRouteError(res, error, 'GET /payments/rests', 'Gagal mengambil daftar kelebihan bayar.');
  }
});

// GET /api/payments/:id — payment detail
router.get('/:id', async (req, res) => {
  try {
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id as string },
      include: {
        party: true,
        account: true,
        splits: { include: { account: true } },
        allocations: { where: { isCancelled: false } },
        journalEntry: {
          include: { items: { include: { account: true } } },
        },
      },
    });
    if (!payment) return res.status(404).json({ error: 'Pembayaran tidak ditemukan.' });
    // A Receive/Pay lists what it still settles: its refunds' negative rows are folded in, as the
    // invoice detail does (plan step 8 §2.6). A refund lists its own negative rows.
    const refundRows = payment.paymentType === 'Receive' || payment.paymentType === 'Pay'
      ? await prisma.paymentAllocation.findMany({
          where: {
            isCancelled: false,
            payment: { sourcePaymentId: payment.id, paymentType: { in: ['VendorRefund', 'CustomerRefund'] }, status: { not: 'Cancelled' } },
          },
          select: { invoiceType: true, invoiceId: true, allocatedAmount: true },
        })
      : [];
    const allocations = await withAllocationInvoiceNumbers(prisma, netOfRefundRows(payment.allocations, refundRows));
    // What a refund of this Receive/Pay can still give back, per part (the refund form's limit).
    const refundable = await refundableViewOf(prisma, payment);
    return res.json({ ...payment, allocations, refundable });
  } catch (error) {
    logger.error({ error }, 'GET /payments/:id error');
    return res.status(500).json({ error: 'Gagal mengambil detail pembayaran.' });
  }
});

// POST /api/payments — record payment/receipt
// POST /api/payments — record payment/receipt. All 6 paymentType branches
// + auto-allocate live in services/paymentSubmit.ts.
router.post('/', humanOnlyWhen('kendali_oleh_orang', (req) => !!req.body?.isOpeningBalance), async (req: AuthRequest, res) => {
  const body = validateBody(CreatePaymentSchema, req.body, res);
  if (!body) return;

  try {
    const { payment, party, openingTakenAmount, unallocatedAmount, depositCredit } = await prisma.$transaction(
      (tx) => submitPaymentInTx(tx, body, req.user!.userId),
      { timeout: 15000 },
    );
    return res.status(201).json({
      ...payment, party, openingTakenAmount, unallocatedAmount,
      depositCredit: depositCredit ? { ...depositCredit, amount: depositCredit.amount.toNumber() } : null,
    });
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /payments', 'Gagal menyimpan pembayaran.');
  }
});

// POST /api/payments/:id/cancel — cancel payment and reverse allocations (invoices and the
// party opening). Every paymentType branch lives in services/paymentCancel.ts.
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  const trail = cancelTrail(req.user!.userId, body.reason);
  try {
    const result = await prisma.$transaction(
      (tx) => cancelPaymentInTx(tx, req.params.id as string, trail),
      { timeout: 15000 },
    );
    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /payments/:id/cancel', 'Gagal membatalkan pembayaran.');
  }
});

/** Deciding reads the balances of the party over the whole book. */
const REST_TX = { timeout: 30_000 };

// POST /api/payments/:id/rest-decisions: deposit, refund, move, correct or leave, for the whole rest or a part.
router.post('/:id/rest-decisions', async (req: AuthRequest, res) => {
  const body = validateBody(RestDecisionSchema, req.body, res);
  if (!body) return;
  try {
    const who = { userId: req.user!.userId, mayCancel: await hasCap(req.user!.role, 'doc.cancel') };
    const decided = await prisma.$transaction((tx) => decidePaymentRestInTx(tx, req.params.id as string, body, who), REST_TX);
    return res.status(201).json(decided);
  } catch (error) {
    return handleRouteError(res, error, 'POST /payments/:id/rest-decisions', 'Gagal menyimpan keputusan kelebihan bayar.');
  }
});

// POST /api/payments/rest-decisions/:id/cancel: takes back the document of the decision.
router.post('/rest-decisions/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const trail = cancelTrail(req.user!.userId, body.reason);
    return res.json(await prisma.$transaction((tx) => cancelRestDecisionInTx(tx, req.params.id as string, trail), REST_TX));
  } catch (error) {
    return handleRouteError(res, error, 'POST /payments/rest-decisions/:id/cancel', 'Gagal membatalkan keputusan kelebihan bayar.');
  }
});

export default router;
