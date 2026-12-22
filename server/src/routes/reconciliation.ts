import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { withJournalLabels } from '../services/ledgerEntryLabels';
import { AuthRequest } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { cashAccountNotMappedError, systemAccounts } from '../services/systemAccounts';
import {
  CreateReconciliationSchema,
  AddStatementItemsSchema,
  MatchItemSchema,
  UnmatchItemSchema,
} from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildReconciliationWhere,
  DEFAULT_RECONCILIATION_SORT,
  RECONCILIATION_SORT_FIELDS,
  reconciliationOrderBy,
} from '../services/reconciliationList';
import {
  asMatchConflict,
  bookBalanceAsOf,
  completeReconciliationInTx,
  draftBookBalances,
  draftFigures,
  entryPageLimit,
  ledgerBalancesToday,
  matchStatementItemInTx,
  parseStatementDate,
  statementDayOf,
  unmatchedEntries,
  unmatchStatementItemInTx,
} from '../services/bankReconciliation';

const router = Router();

/** The stored accounts.balance is never read here; `balance` in responses comes from the ledger. */
const ACCOUNT_SELECT = { id: true, name: true, accountNumber: true } as const;

// GET /api/reconciliation — paged list of reconciliation sessions.
// Query (all optional): page, limit (default 50, max 200), accountId,
// status (Draft | Completed), startDate/endDate (statement date, YYYY-MM-DD),
// search (account name / number / notes), sort (statementDate | account |
// bookBalance | statementBalance | createdAt, "-" = desc; default -statementDate).
// → { data, total, page, limit }. A Draft's bookBalance is the ledger as of its statement date
// (E2-R21); a Completed one keeps the figure stored at completion. account.balance = the ledger today.
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const filter = buildReconciliationWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { page, limit, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const sort = parseSort(query.sort, RECONCILIATION_SORT_FIELDS, DEFAULT_RECONCILIATION_SORT);

    const [data, total] = await Promise.all([
      prisma.bankReconciliation.findMany({
        where: filter.where,
        include: {
          account: { select: ACCOUNT_SELECT },
          _count: { select: { items: true } },
        },
        orderBy: reconciliationOrderBy(sort),
        skip,
        take: limit,
      }),
      prisma.bankReconciliation.count({ where: filter.where }),
    ]);

    // Additive per-row figure for the list: statement items already matched.
    const matched = data.length
      ? await prisma.bankReconciliationItem.groupBy({
          by: ['reconciliationId'],
          where: { reconciliationId: { in: data.map((r) => r.id) }, isMatched: true },
          _count: { _all: true },
        })
      : [];
    const matchedById = new Map(matched.map((m) => [m.reconciliationId, m._count._all]));
    const [draftBooks, today] = await Promise.all([
      draftBookBalances(prisma, data),
      ledgerBalancesToday(prisma, data.map((r) => r.accountId)),
    ]);
    const rows = data.map((r) => ({
      ...r,
      account: { ...r.account, balance: today.get(r.accountId) },
      bookBalance: draftBooks.get(r.id) ?? r.bookBalance,
      statementDay: statementDayOf(r.statementDate),
      matchedCount: matchedById.get(r.id) ?? 0,
    }));

    return res.json({ data: rows, total, page, limit });
  } catch (error) {
    return handleRouteError(res, error, 'GET /reconciliation', 'Gagal mengambil data rekonsiliasi.');
  }
});

// POST /api/reconciliation — create a Draft; bookBalance = the ledger as of the statement date.
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateReconciliationSchema, req.body, res);
  if (!body) return;

  try {
    const account = await prisma.account.findUnique({ where: { id: body.accountId }, select: { id: true, accountNumber: true, name: true } });
    if (!account) throw new BusinessError('Akun tidak ditemukan.');

    // Cash/bank = mapped to CASH by id (E2-R19).
    if (!(await systemAccounts.isCashAccountId(account.id, prisma))) throw cashAccountNotMappedError(account);

    const statementDate = parseStatementDate(body.statementDate);
    const bookBalance = await bookBalanceAsOf(prisma, account.id, statementDayOf(statementDate));
    const reconciliation = await prisma.bankReconciliation.create({
      data: {
        accountId: body.accountId,
        statementDate,
        statementBalance: body.statementBalance,
        bookBalance,
        notes: body.notes || null,
        createdBy: req.user!.userId,
      },
      include: { account: { select: ACCOUNT_SELECT } },
    });
    const today = await ledgerBalancesToday(prisma, [account.id]);

    return res.status(201).json({
      ...reconciliation,
      account: { ...reconciliation.account, balance: today.get(account.id) },
      statementDay: statementDayOf(statementDate),
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /reconciliation', 'Gagal membuat rekonsiliasi.');
  }
});

// GET /api/reconciliation/:id — detail with items and the outstanding book entries.
// Query: cursor (nextCursor of the previous page), limit (default 200, max 1000).
// Outstanding = active ledger rows of the account up to the end of the statement date (WIB) that no
// reconciliation has matched, ordered by date. A Draft carries the live figures (bookBalance as of
// the statement date, outstandingBook, unmatchedStatement, difference); a Completed one its stored
// bookBalance, and the three figures null.
router.get('/:id', async (req, res) => {
  try {
    const id = req.params.id as string;
    const reconciliation = await prisma.bankReconciliation.findUnique({
      where: { id },
      include: {
        account: { select: ACCOUNT_SELECT },
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!reconciliation) {
      return res.status(404).json({ error: 'Rekonsiliasi tidak ditemukan.' });
    }

    const query = req.query as Record<string, unknown>;
    const statementDay = statementDayOf(reconciliation.statementDate);
    const cursor = typeof query.cursor === 'string' && query.cursor !== '' ? query.cursor : null;
    const [page, figures, today] = await Promise.all([
      unmatchedEntries(prisma, reconciliation.accountId, statementDay, { cursor, limit: entryPageLimit(query.limit) }),
      reconciliation.status === 'Draft' ? draftFigures(prisma, reconciliation) : null,
      ledgerBalancesToday(prisma, [reconciliation.accountId]),
    ]);

    return res.json({
      ...reconciliation,
      account: { ...reconciliation.account, balance: today.get(reconciliation.accountId) },
      statementDay,
      bookBalance: figures?.bookBalance ?? reconciliation.bookBalance,
      outstandingBook: figures?.outstandingBook ?? null,
      unmatchedStatement: figures?.unmatchedStatement ?? null,
      difference: figures?.difference ?? null,
      unmatchedLedgerEntries: await withJournalLabels(page.entries),
      unmatchedTruncated: page.truncated,
      unmatchedNextCursor: page.nextCursor,
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /reconciliation/:id', 'Gagal mengambil detail rekonsiliasi.');
  }
});

// POST /api/reconciliation/:id/items — add statement line items
router.post('/:id/items', async (req, res) => {
  const body = validateBody(AddStatementItemsSchema, req.body, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    const reconciliation = await prisma.bankReconciliation.findUnique({
      where: { id },
    });
    if (!reconciliation) throw new BusinessError('Rekonsiliasi tidak ditemukan.');
    if (reconciliation.status !== 'Draft') throw new BusinessError('Rekonsiliasi sudah selesai.');

    const items = await prisma.bankReconciliationItem.createManyAndReturn({
      data: body.items.map((item) => ({
        reconciliationId: reconciliation.id,
        statementAmount: item.statementAmount,
        statementDesc: item.statementDesc || null,
        statementDate: item.statementDate ? new Date(item.statementDate) : null,
      })),
    });

    return res.status(201).json(items);
  } catch (error) {
    return handleRouteError(res, error, 'POST /reconciliation/:id/items', 'Gagal menambah item statement.');
  }
});

// PATCH /api/reconciliation/:id/match — match a statement item to a ledger entry: same account, the
// statement amount equal to the entry's debit - credit (400 RECON_AMOUNT_MISMATCH), dated by the
// statement date (400 RECON_ENTRY_AFTER_STATEMENT), matched nowhere else (409
// RECON_ENTRY_ALREADY_MATCHED, also for a racing match through the unique index).
router.patch('/:id/match', async (req, res) => {
  const body = validateBody(MatchItemSchema, req.body, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    const updated = await prisma.$transaction((tx) => matchStatementItemInTx(tx, id, body.itemId, body.ledgerEntryId));
    return res.json(updated);
  } catch (error) {
    return handleRouteError(res, asMatchConflict(error), 'PATCH /reconciliation/:id/match', 'Gagal mencocokkan item.');
  }
});

// PATCH /api/reconciliation/:id/unmatch — unmatch an item
router.patch('/:id/unmatch', async (req, res) => {
  const body = validateBody(UnmatchItemSchema, req.body, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    const updated = await prisma.$transaction((tx) => unmatchStatementItemInTx(tx, id, body.itemId));
    return res.json(updated);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /reconciliation/:id/unmatch', 'Gagal membatalkan pencocokan.');
  }
});

// POST /api/reconciliation/:id/complete — mark as Completed, only at a 0.00 difference as of the
// statement date (400 RECON_NOT_BALANCED); the book balance is frozen at that value.
router.post('/:id/complete', async (req, res) => {
  try {
    const id = req.params.id as string;
    const updated = await prisma.$transaction((tx) => completeReconciliationInTx(tx, id));
    return res.json(updated);
  } catch (error) {
    return handleRouteError(res, error, 'POST /reconciliation/:id/complete', 'Gagal menyelesaikan rekonsiliasi.');
  }
});

// DELETE /api/reconciliation/:id — delete (only if Draft)
router.delete('/:id', async (req, res) => {
  try {
    const id = req.params.id as string;
    const reconciliation = await prisma.bankReconciliation.findUnique({
      where: { id },
    });
    if (!reconciliation) throw new BusinessError('Rekonsiliasi tidak ditemukan.');
    if (reconciliation.status !== 'Draft') {
      throw new BusinessError('Hanya rekonsiliasi berstatus Draft yang dapat dihapus.');
    }

    await prisma.bankReconciliation.delete({ where: { id } });
    return res.json({ message: 'Rekonsiliasi dihapus.' });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /reconciliation/:id', 'Gagal menghapus rekonsiliasi.');
  }
});

export default router;
