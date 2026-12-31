import { Router, type NextFunction, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap, requirePerm } from '../middleware/auth';
import { humanOnlyWhen } from '../middleware/humanOnly';
import { validateBody } from '../utils/validate';
import { CreateFiscalYearSchema, ReopenFiscalYearSchema } from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { systemAccounts } from '../services/systemAccounts';
import { DOCUMENT_RULE } from '../services/ledger/accountGuard';
import { sourceKeys } from '../services/ledger/journalSource';
import { closeJournalPredicate } from '../services/ledger/closeJournals';
import { postJournal } from '../services/ledger/postJournal';
import { BASELINE_REASON_MESSAGE, acceptBaselineInTx, yearBaseline } from '../services/closeBaselineAccept';
import { ratchetBaselineInTx } from '../services/closeBaselineRatchet';
import { BASELINE_REASON_MIN, CloseChecklistFailedError, assertCloseChecklistPasses, runCloseChecklist } from '../services/fiscalYearClose';
import { lastReopenDay, profitBeforeReopen, reopenFiscalYearInTx } from '../services/fiscalYearReopen';
import { accrueForYearClose, assertYearAccrued } from '../services/yearCloseAccrual';
import { isSuperAdminRole } from '../services/permissionService';
import { requireSuperAdmin } from '../services/superAdminGuard';
import { runMonthEndCheck } from '../services/monthEndCheck';
import { firstString } from '../utils/listQuery';
import { businessToday } from '../utils/businessDate';
import { fiscalYearRange } from '../utils/periodGuard';
import { ACCOUNT_MAPPING_MISSING, SYSTEM_ACCOUNT_ROLES, type SystemAccountRole } from '../types/systemAccounts';
import { logger } from '../lib/logger';

type Tx = Prisma.TransactionClient;

/** CURRENT_PROFIT or RETAINED_EARNINGS, which the year close posts to, is not mapped (defined with the roles). */
export { ACCOUNT_MAPPING_MISSING };
/** Error code (403): only a Super Admin reopens a year. */
export const FY_REOPEN_SUPER_ADMIN = 'FY_REOPEN_SUPER_ADMIN';

/** Rule 22 asks for more than the shared schema: at least 10 characters of reason. */
const REOPEN_REASON_MESSAGE = 'Alasan membuka kembali tahun buku wajib diisi (minimal 10 karakter).';
const ReopenYearSchema = ReopenFiscalYearSchema.extend({
  reason: z.string({ error: REOPEN_REASON_MESSAGE }).trim().min(10, REOPEN_REASON_MESSAGE).max(500, 'Alasan maksimal 500 karakter.'),
});

const router = Router();

/** The role decides, not a capability a role can be given; an agent acts with the role of its user. */
const requireReopenRight = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (req.user && (await isSuperAdminRole(req.user.role))) return next();
    return res.status(403).json({ error: 'Hanya Super Admin yang dapat membuka kembali tahun buku.', code: FY_REOPEN_SUPER_ADMIN });
  } catch (error) {
    return handleRouteError(res, error, 'POST /fiscal-years/:id/reopen', 'Gagal memeriksa hak pengguna. Coba lagi.');
  }
};

/** First account mapped to `role`; a missing mapping is a 400 with its code, not a 500. */
async function mappedAccountId(role: SystemAccountRole): Promise<string> {
  const [account] = await systemAccounts.getAccounts(role);
  if (!account) {
    throw new BusinessError(
      `Akun sistem untuk "${SYSTEM_ACCOUNT_ROLES[role].label}" belum dikonfigurasi. Silakan atur di Pengaturan > Akun Sistem.`,
      ACCOUNT_MAPPING_MISSING,
    );
  }
  return account.id;
}

interface CloseJournalInput {
  year: { id: string; name: string; endDate: Date };
  /** Revenue minus expense of the year; not zero. */
  profit: Prisma.Decimal;
  currentProfitAccountId: string;
  retainedEarningsAccountId: string;
  userId: string;
}

/**
 * Posts the CLOSE journal on the year's last day through postJournal: a profit is DR current profit /
 * CR retained earnings, a loss the other way round. The first close is CLOSE-<name>; after n earlier
 * CLOSE journals of the year (each cancelled by a reopen) it is CLOSE-<name>-R<n+1>. The caller holds
 * the year row FOR UPDATE, so the count cannot race. The lines are fixed by code (DOCUMENT_RULE, no
 * party); the year must be the one of the year's last day; the monthly lock date is skipped (the
 * close locks the year itself).
 */
async function postCloseJournalInTx(tx: Tx, input: CloseJournalInput): Promise<{ id: string; entryNumber: string }> {
  const { year, profit, userId } = input;
  const earlier = await tx.journalEntry.count({ where: closeJournalPredicate(year) });
  const entryNumber = earlier === 0 ? `CLOSE-${year.name}` : `CLOSE-${year.name}-R${earlier + 1}`;
  const zero = new Prisma.Decimal(0);
  const amount = profit.abs();
  // Current profit is debited by a profit and credited by a loss; retained earnings the opposite.
  const currentProfit = { debit: profit.isPositive() ? amount : zero, credit: profit.isNegative() ? amount : zero };
  const retained = { debit: currentProfit.credit, credit: currentProfit.debit };

  const { journal } = await postJournal(tx, {
    entryNumber,
    date: year.endDate,
    narration: `Tutup Buku Tahun ${year.name}`,
    lines: [
      { accountId: input.currentProfitAccountId, ...currentProfit, description: `Tutup akun laba tahun berjalan ${year.name}` },
      { accountId: input.retainedEarningsAccountId, ...retained, description: `Transfer ke laba ditahan ${year.name}` },
    ],
    sourceType: 'FY_CLOSE',
    sourceKey: sourceKeys.close(year.id),
    createdBy: userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'off',
    periodOptions: { ignoreLock: true },
    expectFiscalYearId: year.id,
  });
  return { id: journal.id, entryNumber };
}

// GET /api/fiscal-years. lastReopenDay: until when a closed year may be reopened (its deadline).
router.get('/', async (req, res) => {
  try {
    const years = await prisma.fiscalYear.findMany({ orderBy: { startDate: 'desc' } });
    return res.json(years.map((year) => ({ ...year, lastReopenDay: lastReopenDay(year) })));
  } catch (error) {
    logger.error({ error }, 'GET /fiscal-years error');
    return res.status(500).json({ error: 'Gagal mengambil data tahun fiskal.' });
  }
});

// GET /api/fiscal-years/:id/close-checklist: what blocks or warns before closing the year (preview;
// the close runs the same checks again inside its transaction). The mount opens GET to every user,
// and the checklist names documents, so it needs doc.cancel like the close itself.
router.get('/:id/close-checklist', requireCap('doc.cancel'), async (req, res) => {
  const id = req.params.id as string;
  try {
    const checklist = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const year = await tx.fiscalYear.findUnique({ where: { id } });
      if (!year) throw new BusinessError('Tahun buku tidak ditemukan.');
      return runCloseChecklist(tx, year);
    }, { timeout: 30000 });
    return res.json(checklist);
  } catch (error) {
    return handleRouteError(res, error, 'GET /fiscal-years/:id/close-checklist', 'Gagal memuat daftar cek tutup buku.');
  }
});

const AcceptBaselineSchema = z.object({
  memoNumber: z.string({ error: 'Nomor memo wajib diisi.' }).trim().min(1, 'Nomor memo wajib diisi.').max(100, 'Nomor memo maksimal 100 karakter.'),
  rows: z.array(z.object({
    checkId: z.string().min(1),
    key: z.string().min(1),
    amount: z.string().regex(/^-?\d{1,18}(\.\d{1,2})?$/, 'Jumlah selisih tidak valid.'),
    reason: z.string({ error: BASELINE_REASON_MESSAGE }).trim().min(BASELINE_REASON_MIN, BASELINE_REASON_MESSAGE).max(500, 'Alasan maksimal 500 karakter.'),
  })).min(1, 'Pilih minimal satu selisih.').max(500, 'Terima paling banyak 500 selisih sekaligus.'),
});

// GET /api/fiscal-years/:id/baseline: every difference of the year that can be accepted, and what was accepted.
router.get('/:id/baseline', requireCap('doc.cancel'), async (req, res) => {
  try {
    return res.json(await prisma.$transaction((tx: Prisma.TransactionClient) => yearBaseline(tx, req.params.id as string), { timeout: 30000 }));
  } catch (error) {
    return handleRouteError(res, error, 'GET /fiscal-years/:id/baseline', 'Gagal memuat selisih yang diterima.');
  }
});

// POST /api/fiscal-years/:id/baseline { memoNumber, rows: [{ checkId, key, amount, reason }] }: accepts new or
// larger differences at the amount shown. A Super Admin in person; the only way a baseline goes up.
router.post('/:id/baseline', requireSuperAdmin('Hanya Super Admin sendiri yang dapat menerima selisih tutup buku.'), async (req: AuthRequest, res) => {
  const body = validateBody(AcceptBaselineSchema, req.body ?? {}, res);
  if (!body) return;
  const actor = { userId: req.user!.userId, via: req.user!.via };
  try {
    const result = await prisma.$transaction(
      (tx: Prisma.TransactionClient) => acceptBaselineInTx(tx, { ...body, fiscalYearId: req.params.id as string, actor }), { timeout: 30000 },
    );
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /fiscal-years/:id/baseline', 'Gagal menerima selisih tutup buku.');
  }
});

// GET /api/fiscal-years/month-check?month=YYYY-MM[&check=<id>]: what is still open in one month. Reads one
// snapshot and locks nothing. It needs doc.cancel like the year's checklist, and journal view, as its AIRA
// tool does: it also lists bank balances, unbilled purchases per Supplier and colleagues' claims.
router.get('/month-check', requirePerm('journal'), requireCap('doc.cancel'), async (req, res) => {
  try {
    const input = { month: firstString(req.query.month) ?? '', checkId: firstString(req.query.check), today: businessToday() };
    const result = await prisma.$transaction(
      (tx: Prisma.TransactionClient) => runMonthEndCheck(tx, input),
      { timeout: 45000, isolationLevel: 'RepeatableRead' },
    );
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'GET /fiscal-years/month-check', 'Gagal memuat cek akhir bulan.');
  }
});

// POST /api/fiscal-years (requires settings edit permission)
router.post('/', async (req, res) => {
  const body = validateBody(CreateFiscalYearSchema, req.body, res);
  if (!body) return;

  const start = new Date(body.startDate);
  const end = new Date(body.endDate);

  if (start >= end) {
    return res.status(400).json({ error: 'Tanggal mulai harus sebelum tanggal akhir.' });
  }

  try {
    const overlapping = await prisma.fiscalYear.findFirst({
      where: { OR: [{ startDate: { lte: end }, endDate: { gte: start } }] },
    });

    if (overlapping) {
      return res.status(409).json({
        error: `Tahun fiskal bertumpang tindih dengan "${overlapping.name}". Periksa rentang tanggal.`,
      });
    }

    const year = await prisma.fiscalYear.create({
      data: { name: body.name, startDate: start, endDate: end, isClosed: false },
    });
    return res.status(201).json(year);
  } catch (error: any) {
    logger.error({ error }, 'POST /fiscal-years error');
    if (error.code === 'P2002') return res.status(409).json({ error: 'Nama tahun fiskal sudah digunakan.' });
    return res.status(500).json({ error: 'Gagal membuat tahun fiskal.' });
  }
});

// POST /api/fiscal-years/:id/close: requires settings edit permission and the doc.cancel capability.
// Refused with CLOSE_CHECKLIST_FAILED (and the checklist) while a blocking check fails. A year reopened for
// corrections first gets the delivery accruals it misses, in transactions of their own (yearCloseAccrual.ts).
// An account's stored balance is the sum of its active ledger rows over every year
// (services/ledger/storedBalances.ts); the close does not change it. The year's profit moves to
// retained earnings through the CLOSE journal only, and the profit and loss accounts keep their rows.
router.post('/:id/close', humanOnlyWhen('kendali_oleh_orang'), requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const id = req.params.id as string;
  const userId = req.user!.userId;

  try {
    await accrueForYearClose(prisma, { fiscalYearId: id, userId });
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Waits for postings and cancels that passed assertPeriodOpen (FOR SHARE; new postings reach it
      // through getOpenFiscalYear) to commit, and makes later ones wait for this close, so the sums
      // below see every committed change.
      await tx.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${id} FOR UPDATE`;
      const year = await tx.fiscalYear.findUnique({ where: { id } });
      if (!year) throw new BusinessError('Tahun buku tidak ditemukan.');
      if (year.isClosed) throw new BusinessError('Tahun buku sudah ditutup.');

      const retainedEarningsAccountId = await mappedAccountId('RETAINED_EARNINGS');
      const currentProfitAccountId = await mappedAccountId('CURRENT_PROFIT');
      // After FOR UPDATE, so nothing the checklist counts can change before this close commits.
      await assertCloseChecklistPasses(tx, year);
      await assertYearAccrued(tx, id);
      // What the checklist accepted goes down to what is left; it rolls back with a failed close.
      await ratchetBaselineInTx(tx, { endDay: fiscalYearRange(year).endDay, trigger: 'CLOSE', userId });

      const [revAgg, expAgg] = await Promise.all([
        tx.accountingLedgerEntry.aggregate({
          where: { fiscalYearId: id, isCancelled: false, account: { rootType: 'REVENUE' as any } },
          _sum: { debit: true, credit: true },
        }),
        tx.accountingLedgerEntry.aggregate({
          where: { fiscalYearId: id, isCancelled: false, account: { rootType: 'EXPENSE' as any } },
          _sum: { debit: true, credit: true },
        }),
      ]);

      // Decimal sums, so 0.3 - 0.1 - 0.2 is exactly zero and posts no CLOSE.
      const sum = (v: Prisma.Decimal | null | undefined) => v ?? new Prisma.Decimal(0);
      const netRevenue = sum(revAgg._sum?.credit).minus(sum(revAgg._sum?.debit));
      const netExpense = sum(expAgg._sum?.debit).minus(sum(expAgg._sum?.credit));
      const profit = netRevenue.minus(netExpense);

      const closeJournal = profit.isZero()
        ? null
        : await postCloseJournalInTx(tx, { year, profit, currentProfitAccountId, retainedEarningsAccountId, userId });

      await tx.fiscalYearEvent.create({
        data: {
          fiscalYearId: id, action: 'close', userId, closeJournalId: closeJournal?.id ?? null, profit,
          previousProfit: await profitBeforeReopen(tx, id),
        },
      });

      return tx.fiscalYear.update({
        where: { id },
        data: { isClosed: true, closedAt: new Date(), closedBy: userId, reopenedFrom: null, reopenedUntilDay: null, reopenDeadline: null },
      });
    }, { timeout: 30000 }); // heavy transaction: 30s timeout

    return res.json(result);
  } catch (error: any) {
    if (error instanceof CloseChecklistFailedError) {
      return res.status(400).json({ error: error.message, code: error.code, checklist: error.checklist });
    }
    return handleRouteError(res, error, 'POST /fiscal-years/:id/close', 'Gagal menutup tahun buku.');
  }
});

// POST /api/fiscal-years/:id/reopen: requires settings edit permission and the Super Admin role.
// Body { reason (10..500), fromDay?, untilDay? }. Cancels the active CLOSE journal (kept, status Cancelled,
// with the reason), opens the days given (default the whole year) under the lock date, which does not move,
// and refuses after the deadline (FY_REOPEN_DEADLINE) or while a later year is closed.
router.post('/:id/reopen', humanOnlyWhen('kendali_oleh_orang'), requireReopenRight, async (req: AuthRequest, res) => {
  const fiscalYearId = req.params.id as string;
  const body = validateBody(ReopenYearSchema, req.body ?? {}, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction(
      (tx: Prisma.TransactionClient) => reopenFiscalYearInTx(tx, { ...body, fiscalYearId, userId: req.user!.userId }),
      { timeout: 30000 },
    );
    return res.json(result);
  } catch (error: any) {
    return handleRouteError(res, error, 'POST /fiscal-years/:id/reopen', 'Gagal membuka kembali tahun buku.');
  }
});

export default router;
