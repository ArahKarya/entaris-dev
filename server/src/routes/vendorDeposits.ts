import { Router, type Response } from 'express';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap, requirePermAndCapWhen } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { ApplyVendorDepositSchema, CancelReasonSchema, RefundVendorDepositSchema } from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import {
  applyDepositInTx, cancelApplicationInTx, cancelDepositRefundByJournalInTx, cancelDepositRefundInTx, depositRemaining, offsetDepositInTx,
  refundDepositInTx, reserveDepositRefundNumberInTx, type ReservedRefundNumber,
} from '../services/depositSettlement';
import { businessToday } from '../utils/businessDate';
import { cancelTrail } from '../utils/cancelClaim';
import { cancelDepositPaymentInTx } from '../services/depositCancel';
import { listDepositRefunds } from '../services/depositRefundCancel';
import { logger } from '../lib/logger';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildVendorDepositWhere,
  DEFAULT_VENDOR_DEPOSIT_SORT,
  depositFigures,
  filterVendorByUsage,
  pageVendorDeposits,
  summarizeVendorDeposits,
  toVendorLightRow,
  VENDOR_DEPOSIT_SORT_FIELDS,
} from '../services/vendorDepositList';

const router = Router();

/**
 * A cash refund pays money out of (or into) a cash account as a Payment, so it also needs the
 * payment module and the deposit.refund right (owner decision #18); an offset alone keeps the
 * deposit module right only (plan step 8 §2.5).
 */
const cashRefundGate = requirePermAndCapWhen((req) => Number(req.body?.cashAmount ?? 0) > 0, 'payment', 'deposit.refund');

const DEPOSIT_LIST_INCLUDE = {
  party: true,
  account: { select: { id: true, name: true, accountNumber: true } },
  depositApplications: {
    where: { isCancelled: false },
    select: { id: true, appliedAmount: true, purchaseInvoiceId: true, appliedAt: true },
  },
} satisfies Prisma.PaymentInclude;

type DepositWithApplications = Prisma.PaymentGetPayload<{ include: typeof DEPOSIT_LIST_INCLUDE }>;

/** Row shape returned by both list modes: the payment + computed figures. */
function enrichDeposit(d: DepositWithApplications) {
  return { ...d, ...depositFigures(d.amount, d.refundedAmount, d.depositApplications) };
}

/** Light projection for paging / summary (see services/vendorDepositList). */
async function loadDepositLightRows(where: Prisma.PaymentWhereInput) {
  const rows = await prisma.payment.findMany({
    where,
    select: {
      id: true,
      paymentNumber: true,
      date: true,
      status: true,
      amount: true,
      refundedAmount: true,
      party: { select: { name: true } },
      depositApplications: { where: { isCancelled: false }, select: { appliedAmount: true } },
    },
  });
  return rows.map(toVendorLightRow);
}

// GET /api/vendor-deposits — list vendor deposits.
//
// Two modes (backward compatible):
//  • without `page` (legacy — PaymentModal and other callers): every deposit,
//    filters `partyId` and raw `status` (DocumentStatus), ordered by date desc,
//    response `{ data }` exactly as before.
//  • with `page` (list page): `page`, `limit` (≤200), `status` (Active |
//    PartiallyUsed | FullyUsed | Draft | Submitted | Cancelled), `partyId`,
//    `startDate`/`endDate` (YYYY-MM-DD), `search`, `sort` (e.g. "-remaining")
//    → `{ data, total, page, limit }`; rows also carry `state`.
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    if (query.page !== undefined) return await listDepositsPaged(query, res);

    const { partyId, status } = req.query;

    const where: Prisma.PaymentWhereInput = { paymentType: 'VendorDeposit' };
    if (partyId) where.partyId = partyId as string;
    if (status) where.status = status as any;

    const deposits = await prisma.payment.findMany({
      where,
      include: DEPOSIT_LIST_INCLUDE,
      orderBy: { date: 'desc' },
    });

    return res.json({ data: deposits.map(enrichDeposit) });
  } catch (error) {
    logger.error({ error }, 'GET /vendor-deposits error');
    return res.status(500).json({ error: 'Gagal mengambil data uang muka supplier.' });
  }
});

async function listDepositsPaged(query: Record<string, unknown>, res: Response) {
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 200 });
  const filter = buildVendorDepositWhere(query);
  if (!filter.ok) return res.status(400).json({ error: filter.error });
  const sort = parseSort(query.sort, VENDOR_DEPOSIT_SORT_FIELDS, DEFAULT_VENDOR_DEPOSIT_SORT);

  const light = await loadDepositLightRows(filter.where);
  const { ids, total } = pageVendorDeposits(light, { usage: filter.usage, sort, skip, limit });
  const stateById = new Map(light.map((r) => [r.id, r.state]));

  const rows = ids.length
    ? await prisma.payment.findMany({ where: { id: { in: ids } }, include: DEPOSIT_LIST_INCLUDE })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const data = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ ...enrichDeposit(row), state: stateById.get(id) }] : [];
  });

  return res.json({ data, total, page, limit });
}

// GET /api/vendor-deposits/summary — KPI totals for the same filters as the
// paged list (status, partyId, startDate, endDate, search). Declared before
// any '/:id' route; the module RBAC gate (requirePerm('vendor_deposit')) is
// applied where the router is mounted, so it covers this endpoint too.
router.get('/summary', async (req, res) => {
  try {
    const filter = buildVendorDepositWhere(req.query as Record<string, unknown>);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const light = await loadDepositLightRows(filter.where);
    return res.json(summarizeVendorDeposits(filterVendorByUsage(light, filter.usage)));
  } catch (error) {
    logger.error({ error }, 'GET /vendor-deposits/summary error');
    return res.status(500).json({ error: 'Gagal menghitung ringkasan uang muka supplier.' });
  }
});

// GET /api/vendor-deposits/balance/:partyId — deposit balance per vendor
router.get('/balance/:partyId', async (req, res) => {
  try {
    const { partyId } = req.params;

    const deposits = await prisma.payment.findMany({
      where: { partyId, paymentType: 'VendorDeposit', status: 'Submitted' },
      include: {
        account: { select: { id: true, name: true, accountNumber: true } },
        depositApplications: {
          where: { isCancelled: false },
          select: { id: true, appliedAmount: true, purchaseInvoiceId: true, appliedAt: true },
        },
      },
      orderBy: { date: 'asc' },
    });

    const items = deposits.map((d) => {
      const totalApplied = d.depositApplications.reduce(
        (sum, app) => sum.plus(new Decimal(app.appliedAmount.toString())),
        new Decimal(0)
      );
      const refunded = new Decimal(d.refundedAmount.toString());
      const remaining = depositRemaining({ ...d, applications: d.depositApplications });
      return {
        id: d.id,
        paymentNumber: d.paymentNumber,
        date: d.date,
        amount: Number(d.amount),
        totalApplied: totalApplied.toNumber(),
        totalRefunded: refunded.toNumber(),
        remaining: remaining.toNumber(),
        referenceNo: d.referenceNo,
        account: d.account,
      };
    }).filter((d) => d.remaining > 0.01);

    const totalBalance = items.reduce((sum, d) => sum + d.remaining, 0);

    return res.json({ data: items, totalBalance });
  } catch (error) {
    logger.error({ error }, 'GET /vendor-deposits/balance error');
    return res.status(500).json({ error: 'Gagal mengambil saldo uang muka.' });
  }
});

// PATCH /api/vendor-deposits/:id/cancel — cancel a vendor deposit payment (requires doc.cancel)
router.patch('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const id = req.params.id as string;
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  const trail = cancelTrail(req.user!.userId, body.reason);

  try {
    await prisma.$transaction((tx: Prisma.TransactionClient) => cancelDepositPaymentInTx(tx, id, 'VENDOR', trail), { timeout: 15000 });

    return res.json({ message: 'Uang muka supplier dibatalkan.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'PATCH /vendor-deposits/:id/cancel', 'Gagal membatalkan uang muka supplier.');
  }
});

// POST /api/vendor-deposits/apply — apply deposit to purchase invoice (services/depositSettlement.ts)
router.post('/apply', async (req: AuthRequest, res) => {
  const body = validateBody(ApplyVendorDepositSchema, req.body, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction((tx: Prisma.TransactionClient) => applyDepositInTx(tx, {
      side: 'VENDOR',
      depositId: body.depositPaymentId,
      invoiceId: body.purchaseInvoiceId,
      amount: body.amount,
      date: body.date ?? businessToday(),
      userId: req.user!.userId,
    }), { timeout: 15000 });

    return res.status(201).json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /vendor-deposits/apply', 'Gagal mengaplikasikan uang muka.');
  }
});

// POST /api/vendor-deposits/apply/:id/cancel — cancel deposit application (services/depositSettlement.ts)
router.post('/apply/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction((tx: Prisma.TransactionClient) => cancelApplicationInTx(tx, {
      side: 'VENDOR',
      applicationId: req.params.id as string,
      trail: cancelTrail(req.user!.userId, body.reason),
    }), { timeout: 15000 });

    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /vendor-deposits/apply/:id/cancel', 'Gagal membatalkan aplikasi uang muka.');
  }
});

// POST /api/vendor-deposits/:id/refund — selesaikan sisa uang muka via offset hutang
// (services/depositSettlement.ts: bertanggal, ke Invoice yang dipilih atau FIFO) dan/atau refund kas
// dari vendor (vendor mengembalikan DP ke rekening kita).
router.post('/:id/refund', cashRefundGate, async (req: AuthRequest, res) => {
  const body = validateBody(RefundVendorDepositSchema, req.body, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const depositId = req.params.id as string;
      await tx.$queryRaw`SELECT id FROM payments WHERE id = ${depositId} FOR UPDATE`;

      const deposit = await tx.payment.findUnique({
        where: { id: depositId },
        include: { depositApplications: { where: { isCancelled: false } } },
      });
      if (!deposit) throw new BusinessError('Uang muka tidak ditemukan.');
      if (deposit.paymentType !== 'VendorDeposit') throw new BusinessError('Bukan tipe uang muka supplier.');
      if (deposit.status !== 'Submitted') throw new BusinessError('Uang muka sudah dibatalkan.');

      const remaining = depositRemaining({ ...deposit, applications: deposit.depositApplications });

      const offsetReq = new Decimal(body.offsetAmount);
      const cashReq = new Decimal(body.cashAmount);
      const totalReq = offsetReq.plus(cashReq);
      if (totalReq.gt(remaining.plus(new Decimal('0.01')))) {
        throw new BusinessError(`Total ${totalReq.toFixed(2)} melebihi sisa uang muka ${remaining.toFixed(2)}.`);
      }

      // Offset against payables: deposit (0) -> the chosen or open PIs in id order (1a) -> accounts,
      // dated body.date (step 8 §2.2, §2.5).
      // With a cash refund too, its PAY number is taken after the invoice locks and before the
      // offset's journals, so AP / AR is never held while waiting for the PAY series.
      let reserved: ReservedRefundNumber | undefined;
      const applications = offsetReq.gt(0) || body.allocations?.length
        ? await offsetDepositInTx(tx, {
          side: 'VENDOR',
          depositId,
          date: body.date,
          amount: offsetReq,
          allocations: body.allocations,
          userId: req.user!.userId,
          afterInvoiceLocks: cashReq.gt(0)
            ? async () => { reserved = await reserveDepositRefundNumberInTx(tx, body.date); }
            : undefined,
        })
        : [];
      // Cash refund: a refund Payment with its JV-<PAY> journal (services/depositSettlement.ts, E5-R6).
      const refund = cashReq.gt(0)
        ? await refundDepositInTx(tx, {
          side: 'VENDOR',
          depositId,
          date: body.date,
          cashAccountId: body.cashAccountId!,
          amount: cashReq,
          notes: body.notes,
          userId: req.user!.userId,
          reserved,
        })
        : null;

      return {
        message: 'Uang muka supplier diselesaikan.',
        offsetApplied: offsetReq.toNumber(),
        cashRefunded: cashReq.toNumber(),
        applications: applications.map((a) => a.id),
        cashJournalId: refund?.journalEntryId ?? null,
        refundPaymentId: refund?.id ?? null,
        refundPaymentNumber: refund?.paymentNumber ?? null,
      };
    }, { timeout: 20000 });

    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /vendor-deposits/:id/refund', 'Gagal memproses refund/offset uang muka.');
  }
});

// GET /api/vendor-deposits/:id/refunds — cash refunds of one deposit, newest first: refund Payments and
// refunds posted as journals only (services/depositRefundCancel.ts listDepositRefunds).
router.get('/:id/refunds', async (req, res) => {
  try {
    const refunds = await listDepositRefunds(prisma, 'vendor', req.params.id as string);
    if (!refunds) return res.status(404).json({ error: 'Uang muka tidak ditemukan.' });
    return res.json({ data: refunds });
  } catch (error) {
    logger.error({ error }, 'GET /vendor-deposits/:id/refunds error');
    return res.status(500).json({ error: 'Gagal mengambil daftar refund uang muka.' });
  }
});

// POST /api/vendor-deposits/refunds/:id/cancel — cancel one refund Payment (requires doc.cancel): voids its
// journal, lowers the deposit's refundedAmount and restores the supplier deposit balance
// (services/depositSettlement.ts).
router.post('/refunds/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction(
      (tx: Prisma.TransactionClient) => cancelDepositRefundInTx(tx, {
        side: 'VENDOR',
        refundPaymentId: req.params.id as string,
        trail: cancelTrail(req.user!.userId, body.reason),
      }),
      { timeout: 15000 },
    );
    return res.json({ message: 'Refund uang muka dibatalkan.', ...result });
  } catch (error) {
    return handleRouteError(res, error, 'POST /vendor-deposits/refunds/:id/cancel', 'Gagal membatalkan refund uang muka.');
  }
});

// POST /api/vendor-deposits/:id/refunds/:journalId/cancel — cancel one refund by its journal (requires
// doc.cancel), kept for refunds posted as journals only (owner decision #20); the journal of a refund
// Payment cancels that Payment.
router.post('/:id/refunds/:journalId/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CancelReasonSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const result = await prisma.$transaction(
      (tx: Prisma.TransactionClient) => cancelDepositRefundByJournalInTx(tx, {
        side: 'VENDOR',
        depositId: req.params.id as string,
        journalEntryId: req.params.journalId as string,
        trail: cancelTrail(req.user!.userId, body.reason),
      }),
      { timeout: 15000 },
    );
    return res.json({ message: 'Refund uang muka dibatalkan.', ...result });
  } catch (error) {
    return handleRouteError(res, error, 'POST /vendor-deposits/:id/refunds/:journalId/cancel', 'Gagal membatalkan refund uang muka.');
  }
});

export default router;
