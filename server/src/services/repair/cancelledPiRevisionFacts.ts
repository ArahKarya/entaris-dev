// What 11.S4 reads about a price revision journal that is still active on a cancelled purchase invoice
// (plan step 11, PR-11.S4). Reads only, without locks.
//
// Before the value ledger a revision debited the part for goods in stock to inventory and raised the item's
// average by it, sent the rest to 5.11 and credited the payable. The later cancel left all of that in place,
// and the valuation baseline took the average over. What is left of the amount in the stock value follows
// from the movements since: every stock-out took its share at the average, a stock-in took none.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { PeriodRef } from '../../utils/periodGuard';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { signedQuantity } from '../inventory/stockAsOf';
import { findAleJournalMismatches } from '../ledger/aleSyncCheck';
import { MANUAL_ADJUSTMENT_SOURCES } from '../ledger/partyAdjustments';
import { loadPartyRoleMap, type PartyRole } from '../ledger/partyRules';
import { legacyRevisionsSql } from '../purchasing/purchaseAuditSql';
import type { Tx } from './repairPlan';

export const CANCELLED_PI_REVISIONS_SCRIPT = 'e11-cancelled-pi-revisions';

/** RepairPlanRow.key of a revision journal, and the key of its decision (loadRepairDecisions). */
export const revisionJournalKey = (journalId: string): string => `JV-${journalId}`;
export const revisionJournalId = (key: string): string => key.slice('JV-'.length);

export interface RevisionScope {
  /** Only these revision journals; the whole book without it. */
  journalIds?: readonly string[];
}

const journalSelect = {
  id: true, entryNumber: true, date: true, status: true, fiscalYearId: true, sourceType: true, sourceKey: true, reversedById: true, createdAt: true,
  items: {
    orderBy: { id: 'asc' },
    select: { accountId: true, partyId: true, debit: true, credit: true, account: { select: { accountNumber: true, rootType: true } } },
  },
  purchaseInvoiceRevision: {
    select: {
      id: true, status: true, cancelledAt: true, creditPaymentId: true,
      purchaseInvoice: {
        select: {
          id: true, invoiceNumber: true, status: true, partyId: true, supplier: { select: { name: true } },
          items: {
            where: { inventoryItemId: { not: null } }, orderBy: { id: 'asc' },
            select: { inventoryItem: { select: { id: true, code: true, name: true, accountId: true, currentStock: true, stockValue: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.JournalEntrySelect;

export type RevisionJournal = Prisma.JournalEntryGetPayload<{ select: typeof journalSelect }>;
type StockItem = NonNullable<NonNullable<RevisionJournal['purchaseInvoiceRevision']>['purchaseInvoice']['items'][number]['inventoryItem']>;

/** What one item took of the revision, and where it is now: inStock + sold = delta. */
export interface ItemShare {
  item: StockItem;
  accountId: string;
  accountNumber: string;
  /** What the journal debited to inventory for the item (negative for a price decrease). */
  delta: Decimal;
  qtyAtRevision: Decimal;
  /** Of that quantity, what is still there. */
  qtyLeft: Decimal;
  inStock: Decimal;
  sold: Decimal;
}

/** Why a journal is not this script's to correct. */
export type RevisionDoubt =
  | 'draft-journal' | 'already-reversed' | 'no-revision-record' | 'value-ledger-revision' | 'supplier-credit' | 'manual-journal'
  | 'ledger-differs' | 'unexpected-line';
/** Why the stock share is not known, so only the whole journal can go. */
export type UnknownShare = 'items-unclear' | 'not-in-average' | 'goods-cancelled';

export interface RevisionFacts {
  journal: RevisionJournal;
  /** The journal and its active ledger rows (plan §2.4). */
  periods: PeriodRef[];
  doubt: RevisionDoubt | null;
  /** The payable line: credit - debit, the change of the invoice's payable. Null with a doubt. */
  payable: { accountId: string; partyId: string; delta: Decimal } | null;
  /** debit - credit per inventory account. */
  stock: { accountId: string; accountNumber: string; amount: Decimal }[];
  shares: ItemShare[];
  unknown: UnknownShare | null;
}

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), new Decimal(0));

/** Journals an earlier run corrected with journals of its own (keys '<journal>' and '<journal>-<item>'). */
async function correctedJournals(tx: Tx): Promise<(journalId: string) => boolean> {
  const posted = await tx.journalEntry.findMany({
    where: { sourceKey: { startsWith: `REPAIR:${CANCELLED_PI_REVISIONS_SCRIPT}:` }, status: 'Submitted' }, select: { sourceKey: true },
  });
  const ids = posted.map(({ sourceKey }) => (sourceKey ?? '').slice((sourceKey ?? '').lastIndexOf(':') + 1));
  return (journalId) => ids.some((id) => id === journalId || id.startsWith(`${journalId}-`));
}

/** The journals the purchase audit (7.0 legacy-revisions) reports as active on a cancelled invoice and no run has corrected yet, oldest first. */
export async function findCancelledPiRevisions(tx: Tx, { journalIds }: RevisionScope = {}): Promise<RevisionJournal[]> {
  const found = await tx.$queryRaw<{ key: string; cause: string }[]>(legacyRevisionsSql());
  const corrected = await correctedJournals(tx);
  const ids = found.filter((r) => r.cause === 'cancelled-invoice-active-revision' && (!journalIds || journalIds.includes(r.key)) && !corrected(r.key)).map((r) => r.key);
  return tx.journalEntry.findMany({ where: { id: { in: ids } }, orderBy: [{ date: 'asc' }, { entryNumber: 'asc' }], select: journalSelect });
}

/**
 * How much of what the item held at the revision is still there, given the stock-ins and stock-outs since,
 * in the order they were posted. Without a stock-in in between it is simply the stock now.
 */
export function quantityLeft(stockNow: Decimal.Value, since: readonly { movementType: Parameters<typeof signedQuantity>[0]; quantity: Decimal.Value }[]): { atRevision: Decimal; left: Decimal } {
  const changes = since.map((m) => signedQuantity(m.movementType, m.quantity));
  const atRevision = new Decimal(stockNow).minus(sum(changes));
  const end = changes.reduce(({ stock, left }, change) => {
    const next = stock.plus(change);
    if (change.gte(0)) return { stock: next, left };
    return { stock: next, left: next.lte(0) ? new Decimal(0) : left.times(next).div(stock) };
  }, { stock: atRevision, left: Decimal.max(atRevision, 0) });
  return { atRevision, left: end.left };
}

/**
 * Amount per item on one inventory account. The old journal has one line per account; with several items
 * on it, the receipts tell them apart, because the revision wrote its price over the STT movement. Taken
 * only when those amounts add up to the line.
 */
async function amountPerItem(tx: Tx, invoiceId: string, items: readonly StockItem[], amount: Decimal): Promise<Map<string, Decimal> | null> {
  if (items.length === 1) return new Map([[items[0].id, amount]]);
  const lines = await tx.$queryRaw<{ itemId: string; receipts: number; delta: string }[]>`
    SELECT l.inventory_item_id AS "itemId", COUNT(*)::int AS receipts, MIN(m.total_value - ROUND(g.locked_unit_cost * m.quantity, 2))::text AS delta
      FROM purchase_invoice_items l
      JOIN purchase_invoices pi ON pi.id = l.purchase_invoice_id
      JOIN goods_receipts gr ON gr.party_id = pi.party_id
      JOIN goods_receipt_items g ON g.goods_receipt_id = gr.id AND g.inventory_item_id = l.inventory_item_id
      JOIN stock_movements m ON m.id = g.stock_movement_id AND NOT m.is_cancelled AND m.quantity = l.quantity AND m.unit_cost = l.rate
     WHERE pi.id = ${invoiceId} AND l.inventory_item_id = ANY(${items.map((i) => i.id)}::text[])
       AND m.total_value <> ROUND(g.locked_unit_cost * m.quantity, 2)
     GROUP BY l.id, l.inventory_item_id`;
  if (lines.some((l) => l.receipts > 1) || !sum(lines.map((l) => dec(l.delta))).eq(amount)) return null;
  return lines.reduce((all, l) => new Map([...all, [l.itemId, (all.get(l.itemId) ?? new Decimal(0)).plus(l.delta)]]), new Map<string, Decimal>());
}

const MOVES_STOCK = ['In', 'Out', 'AdjustmentIn', 'AdjustmentOut'] as const;

async function shareOf(tx: Tx, journal: RevisionJournal, item: StockItem, account: RevisionFacts['stock'][number], delta: Decimal): Promise<ItemShare | UnknownShare> {
  const moved = { itemId: item.id, movementType: { in: [...MOVES_STOCK] } };
  // A cancel moved goods at the average of its day and posted no COGS for them: neither in stock nor sold.
  const cancelled = await tx.stockMovement.count({
    where: { ...moved, isCancelled: true, createdAt: { lte: journal.createdAt }, updatedAt: { gt: journal.createdAt } },
  });
  if (cancelled > 0) return 'goods-cancelled';
  const since = await tx.stockMovement.findMany({
    where: { ...moved, isCancelled: false, createdAt: { gt: journal.createdAt } }, orderBy: [{ createdAt: 'asc' }, { movementNumber: 'asc' }],
    select: { movementType: true, quantity: true },
  });
  const { atRevision, left } = quantityLeft(item.currentStock.toString(), since.map((m) => ({ ...m, quantity: m.quantity.toString() })));
  if (atRevision.lte(0)) return 'not-in-average';
  const inStock = delta.times(left).div(atRevision).toDecimalPlaces(2);
  return { item, ...account, delta, qtyAtRevision: atRevision, qtyLeft: left, inStock, sold: delta.minus(inStock) };
}

/** The share of every item on the journal's inventory lines, or why it cannot be told. */
async function sharesOf(tx: Tx, journal: RevisionJournal, stock: RevisionFacts['stock'], roleAccountId: string | null): Promise<ItemShare[] | UnknownShare> {
  const invoice = journal.purchaseInvoiceRevision!.purchaseInvoice;
  const items = [...new Map(invoice.items.flatMap(({ inventoryItem: i }) => (i ? [[i.id, i] as const] : []))).values()];
  const shares: ItemShare[] = [];
  for (const account of stock) {
    const own = items.filter((i) => (i.accountId ?? roleAccountId) === account.accountId);
    const amounts = own.length > 0 ? await amountPerItem(tx, invoice.id, own, account.amount) : null;
    if (!amounts) return 'items-unclear';
    for (const item of own.filter((i) => !(amounts.get(i.id) ?? new Decimal(0)).isZero())) {
      const share = await shareOf(tx, journal, item, account, amounts.get(item.id)!);
      if (typeof share === 'string') return share;
      shares.push(share);
    }
  }
  return shares;
}

interface Readings {
  inventoryIds: ReadonlySet<string>;
  roles: ReadonlyMap<string, PartyRole>;
  roleAccountId: string | null;
  /** Journals whose ledger rows differ from their lines. */
  mismatched: ReadonlySet<string>;
}

type Lines = Pick<RevisionFacts, 'payable' | 'stock'>;

/** The payable and the inventory lines; null when the journal has any other line than those and income or expense. */
function readLines({ items, purchaseInvoiceRevision }: RevisionJournal, { inventoryIds, roles }: Readings): Lines | null {
  const partyId = purchaseInvoiceRevision!.purchaseInvoice.partyId;
  const net = (lines: RevisionJournal['items']): Decimal => sum(lines.map((l) => dec(l.debit).minus(dec(l.credit))));
  const payable = items.filter((l) => roles.get(l.accountId) === 'AP' && l.partyId === partyId);
  const stock = items.filter((l) => inventoryIds.has(l.accountId));
  const result = items.filter((l) => ['REVENUE', 'EXPENSE'].includes(l.account.rootType));
  if (payable.length + stock.length + result.length !== items.length || new Set(payable.map((l) => l.accountId)).size !== 1) return null;
  const accounts = new Map(stock.map((l) => [l.accountId, l.account.accountNumber]));
  return {
    payable: { accountId: payable[0].accountId, partyId, delta: net(payable).negated() },
    stock: [...accounts].map(([accountId, accountNumber]) => ({ accountId, accountNumber, amount: net(stock.filter((l) => l.accountId === accountId)) }))
      .filter((a) => !a.amount.isZero()),
  };
}

async function doubtOf(tx: Tx, journal: RevisionJournal, { mismatched }: Readings): Promise<RevisionDoubt | null> {
  const revision = journal.purchaseInvoiceRevision;
  if (journal.status === 'Draft') return 'draft-journal';
  if (journal.reversedById) return 'already-reversed';
  if (!revision) return 'no-revision-record';
  const valueRows = await tx.stockMovement.count({
    where: { isCancelled: false, OR: [{ journalEntryId: journal.id }, { referenceType: 'PurchaseRevision', referenceId: revision.purchaseInvoice.id }] },
  });
  if (journal.sourceKey || valueRows > 0) return 'value-ledger-revision';
  if (revision.creditPaymentId) return 'supplier-credit';
  // Its payable counts as a manual adjustment of the Supplier, so the subledger follows it.
  if (MANUAL_ADJUSTMENT_SOURCES.some((s) => s === journal.sourceType)) return 'manual-journal';
  return mismatched.has(journal.id) ? 'ledger-differs' : null;
}

async function factsOf(tx: Tx, journal: RevisionJournal, readings: Readings): Promise<RevisionFacts> {
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journal.id, isCancelled: false }, orderBy: { id: 'asc' }, select: { date: true, fiscalYearId: true },
  });
  const periods = [journal, ...ledger].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));
  const doubt = await doubtOf(tx, journal, readings);
  const lines = doubt ? null : readLines(journal, readings);
  if (!lines) return { journal, periods, doubt: doubt ?? 'unexpected-line', payable: null, stock: [], shares: [], unknown: null };
  const shares = await sharesOf(tx, journal, lines.stock, readings.roleAccountId);
  return { journal, periods, doubt, ...lines, ...(typeof shares === 'string' ? { shares: [], unknown: shares } : { shares, unknown: null }) };
}

export async function loadRevisionFacts(tx: Tx, scope: RevisionScope = {}): Promise<RevisionFacts[]> {
  const journals = await findCancelledPiRevisions(tx, scope);
  if (journals.length === 0) return [];
  const { rows } = await findAleJournalMismatches(tx, { journalIds: journals.map((j) => j.id) });
  const readings: Readings = {
    inventoryIds: new Set((await inventoryAccountSet(tx)).map((a) => a.id)),
    roles: await loadPartyRoleMap(tx, journals.flatMap((j) => j.items.map((l) => l.accountId))),
    roleAccountId: await inventoryAccountFor(tx, { accountId: null }),
    mismatched: new Set(rows.map((r) => r.journalId)),
  };
  const facts: RevisionFacts[] = [];
  for (const journal of journals) facts.push(await factsOf(tx, journal, readings));
  return facts;
}
