import { Router } from 'express';
import { Prisma } from '@prisma/client';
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
  UpdateStatementItemSchema,
} from '../utils/schemas';
import { BusinessError, handleRouteError } from '../utils/errors';
import { parseListPaging, parseSort, type SortSpec } from '../utils/listQuery';
import {
  buildReconciliationWhere,
  DEFAULT_RECONCILIATION_SORT,
  RECONCILIATION_SORT_FIELDS,
  reconciliationOrderBy,
  type ReconciliationSortField,
} from '../services/reconciliationList';
import {
  addStatementItemsInTx,
  asMatchConflict,
  bookBalanceAsOf,
  completeReconciliationInTx,
  deleteDraftInTx,
  deleteStatementItemInTx,
  draftBookBalances,
  draftFigures,
  entryPageLimit,
  ledgerBalancesToday,
  matchStatementItemInTx,
  parseStatementDate,
  statementDayOf,
  unmatchedEntries,
  unmatchStatementItemInTx,
  updateStatementItemInTx,
  voidedMatchItemIds,
} from '../services/bankReconciliation';
import { RECON_SUGGEST_PAGE_DEFAULT, RECON_SUGGEST_PAGE_MAX, suggestForReconciliation } from '../services/reconciliationSuggest';

const router = Router();

/** The stored accounts.balance is never read here; `balance` in responses comes from the ledger. */
const ACCOUNT_SELECT = { id: true, name: true, accountNumber: true } as const;

const LIST_INCLUDE = {
  account: { select: ACCOUNT_SELECT },
  _count: { select: { items: true } },
} as const;

/**
 * Ids of one list page ordered by the book balance shown: a Draft's as of its statement date, so the
 * order matches the column even after a backdated posting (the stored figure is the creation one).
 * Same tie-breakers as reconciliationOrderBy. Reads every filtered row's id (one per account and
 * statement, a small table).
 */
async function pageIdsByShownBookBalance(
  where: Prisma.BankReconciliationWhereInput,
  dir: 'asc' | 'desc',
  skip: number,
  take: number,
): Promise<string[]> {
  const rows = await prisma.bankReconciliation.findMany({
    where,
    select: { id: true, accountId: true, statementDate: true, status: true, bookBalance: true, createdAt: true },
  });
  const drafts = await draftBookBalances(prisma, rows);
  const sign = dir === 'asc' ? 1 : -1;
  const shown = new Map(rows.map((r) => [r.id, drafts.get(r.id) ?? new Prisma.Decimal(r.bookBalance)]));
  const ordered = [...rows].sort((a, b) =>
    sign * shown.get(a.id)!.comparedTo(shown.get(b.id)!)
    || b.statementDate.getTime() - a.statementDate.getTime()
    || b.createdAt.getTime() - a.createdAt.getTime()
    || sign * (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ordered.slice(skip, skip + take).map((r) => r.id);
}

/** One list page; sort=bookBalance orders by the figure shown. */
async function listRows(
  where: Prisma.BankReconciliationWhereInput,
  sort: SortSpec<ReconciliationSortField>,
  skip: number,
  take: number,
) {
  if (sort.field !== 'bookBalance') {
    return prisma.bankReconciliation.findMany({ where, include: LIST_INCLUDE, orderBy: reconciliationOrderBy(sort), skip, take });
  }
  const ids = await pageIdsByShownBookBalance(where, sort.dir, skip, take);
  const rows = await prisma.bankReconciliation.findMany({ where: { id: { in: ids } }, include: LIST_INCLUDE });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

// GET /api/reconciliation — paged list of reconciliation sessions.
// Query (all optional): page, limit (default 50, max 200), accountId,
// status (Draft | Completed), startDate/endDate (statement date, YYYY-MM-DD),
// search (account name / number / notes), sort (statementDate | account |
// bookBalance | statementBalance | createdAt, "-" = desc; default -statementDate).
// → { data, total, page, limit }. A Draft's bookBalance is the ledger as of its statement date
// (E2-R21), and sort=bookBalance orders by that figure; a Completed one keeps the figure stored at
// completion. account.balance = the ledger today.
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const filter = buildReconciliationWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { page, limit, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const sort = parseSort(query.sort, RECONCILIATION_SORT_FIELDS, DEFAULT_RECONCILIATION_SORT);

    const [data, total] = await Promise.all([
      listRows(filter.where, sort, skip, limit),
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
// reconciliation up to the statement date has matched, ordered by date. A Draft carries the live
// figures (bookBalance as of the statement date, outstandingBook, unmatchedStatement, carriedStatement
// = unmatched lines of the account's earlier reconciliations, difference); a Completed one its stored
// bookBalance, and the four figures null. items[].matchedEntryCancelled: matched to an entry voided
// since, counted as unmatched (unmatch it and match the replacement).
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
    const [page, figures, today, voided] = await Promise.all([
      unmatchedEntries(prisma, reconciliation.accountId, statementDay, { cursor, limit: entryPageLimit(query.limit) }),
      reconciliation.status === 'Draft' ? draftFigures(prisma, reconciliation) : null,
      ledgerBalancesToday(prisma, [reconciliation.accountId]),
      voidedMatchItemIds(prisma, reconciliation.id),
    ]);

    return res.json({
      ...reconciliation,
      items: reconciliation.items.map((item) => ({ ...item, matchedEntryCancelled: voided.has(item.id) })),
      account: { ...reconciliation.account, balance: today.get(reconciliation.accountId) },
      statementDay,
      bookBalance: figures?.bookBalance ?? reconciliation.bookBalance,
      outstandingBook: figures?.outstandingBook ?? null,
      unmatchedStatement: figures?.unmatchedStatement ?? null,
      carriedStatement: figures?.carriedStatement ?? null,
      difference: figures?.difference ?? null,
      unmatchedLedgerEntries: await withJournalLabels(page.entries),
      unmatchedTruncated: page.truncated,
      unmatchedNextCursor: page.nextCursor,
    });
  } catch (error) {
    return handleRouteError(res, error, 'GET /reconciliation/:id', 'Gagal mengambil detail rekonsiliasi.');
  }
});

// POST /api/reconciliation/:id/items — add statement line items to a Draft (under the row lock, so a
// concurrent Complete either sees them or refuses them); a bad line date -> 400 RECON_STATEMENT_DATE_INVALID.
router.post('/:id/items', async (req, res) => {
  const body = validateBody(AddStatementItemsSchema, req.body, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    const items = await prisma.$transaction((tx) => addStatementItemsInTx(tx, id, body.items));

    return res.status(201).json(items);
  } catch (error) {
    return handleRouteError(res, error, 'POST /reconciliation/:id/items', 'Gagal menambah baris rekening koran.');
  }
});

// PATCH /api/reconciliation/:id/items/:itemId — correct a statement line of a Draft (any of amount,
// description, date) while it is not matched: 404 RECON_ITEM_NOT_FOUND, 409 RECON_ITEM_MATCHED.
router.patch('/:id/items/:itemId', async (req, res) => {
  const body = validateBody(UpdateStatementItemSchema, req.body, res);
  if (!body) return;

  try {
    const { id, itemId } = req.params as { id: string; itemId: string };
    return res.json(await prisma.$transaction((tx) => updateStatementItemInTx(tx, id, itemId, body)));
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /reconciliation/:id/items/:itemId', 'Gagal mengubah baris rekening koran.');
  }
});

// DELETE /api/reconciliation/:id/items/:itemId — same conditions as the correction above. Answers
// with the deleted line, which is what the audit trail keeps of it.
router.delete('/:id/items/:itemId', async (req, res) => {
  try {
    const { id, itemId } = req.params as { id: string; itemId: string };
    const deleted = await prisma.$transaction((tx) => deleteStatementItemInTx(tx, id, itemId));
    return res.json({ ...deleted, message: 'Baris rekening koran dihapus.' });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /reconciliation/:id/items/:itemId', 'Gagal menghapus baris rekening koran.');
  }
});

// GET /api/reconciliation/:id/suggestions — book entries each unmatched statement line of a Draft may
// belong to (at most 3 per line, of exactly its amount). Writes nothing; match through /:id/match.
// A line matched to an entry voided since is listed as `entri_dibatalkan`: unmatch it first.
// Query: cursor (nextCursor of the previous page), limit (statement lines, default 30, max 500).
router.get('/:id/suggestions', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    return res.json(await suggestForReconciliation(prisma, req.params.id as string, {
      cursor: typeof query.cursor === 'string' && query.cursor !== '' ? query.cursor : null,
      limit: entryPageLimit(query.limit, RECON_SUGGEST_PAGE_DEFAULT, RECON_SUGGEST_PAGE_MAX),
    }));
  } catch (error) {
    return handleRouteError(res, error, 'GET /reconciliation/:id/suggestions', 'Gagal mengambil saran pencocokan.');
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

// DELETE /api/reconciliation/:id — delete (only if Draft, checked under the row lock)
router.delete('/:id', async (req, res) => {
  try {
    const id = req.params.id as string;
    await prisma.$transaction((tx) => deleteDraftInTx(tx, id));
    return res.json({ message: 'Rekonsiliasi dihapus.' });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /reconciliation/:id', 'Gagal menghapus rekonsiliasi.');
  }
});

export default router;
