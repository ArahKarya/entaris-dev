// The one finder of what the old deferred-COGS queue left behind (E3-R17, plan step 11 PR-11.I1): queue
// rows never closed, and active settlement journals of cancelled invoices. Read by the health check
// (routes/health/inventoryChecks.ts) and by the repair (services/repair/cogsQueueLegacy.ts). Reads only.
import { Prisma, type PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { LEGACY_COGS_SETTLE } from '../cogsBackfillService';
import { sourceKeys } from '../ledger/journalSource';

type Db = Prisma.TransactionClient | PrismaClient;

export const OPEN_QUEUE_STATUSES: readonly string[] = ['Pending', 'PartiallySettled'];

/** Script and kind of the journal that corrects a settlement journal of a closed year, with the settlement journal as id. */
export const COGS_QUEUE_SCRIPT = 'e11-cogs-queue-legacy';
export const COGS_CLOSED_KIND = 'cogs-closed';

/** Limits a search; without one it covers the whole book. */
export interface LegacyCogsScope {
  itemIds?: readonly string[];
  journalIds?: readonly string[];
}

const dec = (v: { toString(): string }) => new Decimal(v.toString());

const QUEUE_INCLUDE = {
  salesInvoice: { select: { id: true, invoiceNumber: true, date: true, status: true, fiscalYearId: true } },
  inventoryItem: { select: { id: true, code: true, name: true, accountId: true, currentStock: true, averageCost: true, stockValue: true } },
  fiscalYear: { select: { name: true, isClosed: true } },
} satisfies Prisma.CogsBackfillQueueInclude;

export type LegacyQueueRow = Prisma.CogsBackfillQueueGetPayload<{ include: typeof QUEUE_INCLUDE }>;

export const isInvoiceCancelled = (row: { salesInvoice: { status: string } }): boolean => row.salesInvoice.status === 'Cancelled';

/** Rows still open, and those of a cancelled invoice that were not closed with it; oldest first. */
export function findLegacyCogsQueues(db: Db, { itemIds }: LegacyCogsScope = {}): Promise<LegacyQueueRow[]> {
  return db.cogsBackfillQueue.findMany({
    where: {
      inventoryItemId: itemIds && { in: [...itemIds] },
      OR: [{ status: { in: [...OPEN_QUEUE_STATUSES] } }, { status: { not: 'Cancelled' }, salesInvoice: { status: 'Cancelled' } }],
    },
    include: QUEUE_INCLUDE,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

/** A run of COGS_QUEUE_SCRIPT that settled open rows of an item at its average of that moment, and was not undone. */
export interface RepairSettlement {
  itemId: string;
  runId: string;
  journalEntryId: string | null;
  /** Its value row; null when the settlement came to nothing. */
  movementId: string | null;
  qty: Decimal;
  at: Date;
}

/**
 * Settlements by repair runs, oldest first. An error the average held at the time went to COGS in part, also
 * where the settlement came to nothing, so whatever takes that error off the stock later must look here first:
 * a decision `skip` on it is not final. The undo of the run deletes them. repair/settledErrors.ts tells the errors apart.
 */
export async function findRepairSettlements(db: Db, itemIds: readonly string[]): Promise<RepairSettlement[]> {
  const rows = await db.cogsBackfillSettlement.findMany({
    where: { triggerSource: 'Repair', queue: { inventoryItemId: { in: [...itemIds] } } },
    select: {
      triggerRefId: true, qtySettled: true, journalEntryId: true, createdAt: true, queue: { select: { inventoryItemId: true } },
      journalEntry: { select: { stockMovement: { select: { id: true } } } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  // One settlement of an item closes several queue rows at one average.
  const settlements = new Map<string, RepairSettlement>();
  for (const { triggerRefId, qtySettled, journalEntryId, journalEntry, createdAt, queue: { inventoryItemId: itemId } } of rows) {
    const refId = triggerRefId ?? '';
    const first = settlements.get(refId);
    settlements.set(refId, first ? { ...first, qty: first.qty.plus(qtySettled.toString()) } : {
      // '<run>-<item>' (cogsQueueLegacyApply.ts).
      itemId, runId: refId.replace(`-${itemId}`, ''), journalEntryId, movementId: journalEntry?.stockMovement?.id ?? null, qty: dec(qtySettled), at: createdAt,
    });
  }
  return [...settlements.values()];
}

/** The runs behind `settlements`, for the CSV. */
export const settlingRuns = (settlements: readonly RepairSettlement[]): string => [...new Set(settlements.map((s) => s.runId))].join(', ');

const JOURNAL_INCLUDE = {
  items: { include: { account: { select: { accountNumber: true, name: true, rootType: true } } }, orderBy: { id: 'asc' } },
  fiscalYear: { select: { name: true } },
  cogsBackfillSettlements: {
    include: { queue: { select: { inventoryItemId: true, salesInvoice: { select: { id: true, invoiceNumber: true, status: true } } } } },
    orderBy: { id: 'asc' },
  },
  stockMovement: { select: { id: true, itemId: true, valueDelta: true, createdAt: true, referenceType: true, movementType: true, isCancelled: true } },
} satisfies Prisma.JournalEntryInclude;

type SettlementJournal = Prisma.JournalEntryGetPayload<{ include: typeof JOURNAL_INCLUDE }>;

export interface LegacySettleJournal {
  journal: SettlementJournal;
  itemId: string;
  /** Its value row (LEGACY_COGS_SETTLE); null for a journal from before the value book. */
  value: { id: string; valueDelta: Decimal; createdAt: Date } | null;
  /** An invoice that is still valid was settled by it as well. */
  shared: boolean;
  /** The part of the cancelled invoices, what the valid ones do not account for: + when it moved cost from stock to COGS. */
  cancelledAmount: Decimal;
}

/** A journal and its settlements differ by more than this: the settlement of an invoice cancelled since is gone. */
const SETTLED_TOLERANCE = new Prisma.Decimal('0.01');

/**
 * Active settlement journals that moved another amount out of stock than the settlements they still
 * have. closeCogsBackfillForSalesInvoice leaves a journal shared with a valid invoice active and
 * deletes the settlements of the cancelled one, so nothing else shows its part.
 */
async function findPartlyCancelledJournals(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT s.journal_entry_id AS id
      FROM cogs_backfill_settlements s JOIN journal_entries j ON j.id = s.journal_entry_id AND j.status = 'Submitted'
     GROUP BY s.journal_entry_id
    HAVING ABS(SUM(s.differential) - (
      SELECT SUM(l.credit - l.debit) FROM journal_entry_accounts l JOIN accounts a ON a.id = l.account_id AND a."rootType" = 'ASSET'
       WHERE l.journal_entry_id = s.journal_entry_id)) > ${SETTLED_TOLERANCE}::numeric`;
  return rows.map((r) => r.id);
}

const sumOf = <T>(rows: readonly T[], amount: (row: T) => { toString(): string }) =>
  rows.reduce((sum, r) => sum.plus(amount(r).toString()), new Decimal(0));

/**
 * Active settlement journals that settled a cancelled invoice, oldest first. One that a journal of the
 * current period already corrects (COGS_CLOSED_KIND) is left out: it stays active in its closed year.
 */
export async function findCancelledSettleJournals(db: Db, { itemIds, journalIds }: LegacyCogsScope = {}): Promise<LegacySettleJournal[]> {
  const journals = await db.journalEntry.findMany({
    where: {
      id: journalIds && { in: [...journalIds] },
      status: 'Submitted',
      cogsBackfillSettlements: { some: { queue: { inventoryItemId: itemIds && { in: [...itemIds] } } } },
      OR: [
        { cogsBackfillSettlements: { some: { queue: { salesInvoice: { status: 'Cancelled' } } } } },
        { id: { in: await findPartlyCancelledJournals(db) } },
      ],
    },
    include: JOURNAL_INCLUDE,
    orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }],
  });
  const keyOf = (id: string) => sourceKeys.repair(COGS_QUEUE_SCRIPT, COGS_CLOSED_KIND, id);
  const corrections = await db.journalEntry.findMany({
    where: { sourceKey: { in: journals.map((j) => keyOf(j.id)) }, status: 'Submitted' }, select: { sourceKey: true },
  });
  const corrected = new Set(corrections.map((c) => c.sourceKey));
  return journals.filter((j) => !corrected.has(keyOf(j.id))).map((journal) => {
    const settlements = journal.cogsBackfillSettlements;
    const valid = settlements.filter((s) => !isInvoiceCancelled(s.queue));
    const stock = journal.items.filter((i) => i.account.rootType === 'ASSET');
    const moved = stock.length > 0 ? sumOf(stock, (i) => i.credit.minus(i.debit)) : sumOf(settlements, (s) => s.differential);
    const row = journal.stockMovement;
    const backed = row !== null && row.referenceType === LEGACY_COGS_SETTLE && row.movementType === 'Revaluation' && !row.isCancelled;
    return {
      journal, itemId: settlements[0].queue.inventoryItemId, shared: valid.length > 0,
      value: backed ? { id: row.id, valueDelta: dec(row.valueDelta), createdAt: row.createdAt } : null,
      cancelledAmount: moved.minus(sumOf(valid, (s) => s.differential)),
    };
  });
}
