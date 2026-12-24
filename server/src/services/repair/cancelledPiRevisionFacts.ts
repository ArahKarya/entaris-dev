// What 11.S4 reads about a price revision journal that is still active on a cancelled purchase invoice
// (plan step 11, PR-11.S4). Reads only, without locks.
//
// Before the value ledger a revision debited the part for goods in stock to inventory and raised the item's
// average by it, sent the rest to 5.11 and credited the payable. The later cancel left all of that in place,
// and the valuation baseline took the average over. What is left of the amount in the stock value follows
// from the movements since: every stock-out took its share at the average, a sales return brought back the
// share its delivery took, any other stock-in holds none.
//
// A settlement of the old COGS queue by e11-cogs-queue-legacy moves value without goods. While the amount was in
// the average it took a part to COGS that the movements do not show, so the share is not known then.

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { PeriodRef } from '../../utils/periodGuard';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { findRepairSettlements, settlingRuns } from '../inventory/legacyCogsQueue';
import { signedQuantity } from '../inventory/stockAsOf';
import { findAleJournalMismatches } from '../ledger/aleSyncCheck';
import { MANUAL_ADJUSTMENT_SOURCES, manualAdjustmentJournals, type ManualAdjustmentJournal } from '../ledger/partyAdjustments';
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

/** What one item took of the revision, and where it is now: inStock + sold + used = delta. */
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
  /** Went out with deliveries and direct sales, so it is in COGS (or will be, once the delivery is billed). */
  sold: Decimal;
  /** Went out for anything else: production, a purchase return, a count, a manual stock-out. No sale stands behind it. */
  used: Decimal;
  /** The quantities behind `used`, per reference type of the stock-outs. */
  usedBy: ReadonlyMap<string, Decimal>;
}

/** Why a journal is not this script's to correct. */
export type RevisionDoubt =
  | 'draft-journal' | 'already-reversed' | 'no-revision-record' | 'value-ledger-revision' | 'supplier-credit' | 'manual-journal'
  | 'ledger-differs' | 'unexpected-line';
/** Why the stock share is not known, so only the whole journal can go. */
export type UnknownShare = 'items-unclear' | 'not-in-average' | 'goods-cancelled' | 'goods-returned' | 'queue-settled';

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
  /** With 'queue-settled': the runs of e11-cogs-queue-legacy to undo first. */
  settledBy: string | null;
  /** Manual journals that moved the Supplier's payable the other way since the revision: one may have corrected it already. */
  manual: ManualAdjustmentJournal[];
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

/** `use` of the stock-outs whose cost became COGS. */
export const SOLD = 'sold';

export interface LaterMovement {
  id: string;
  movementType: Parameters<typeof signedQuantity>[0];
  quantity: Decimal.Value;
  /** What a stock-out was for: SOLD, or the reference type of the document that used the goods. */
  use?: string;
  /** The stock-out whose goods a stock-in brought back at the value they left with. */
  returns?: string;
}

/**
 * Where the goods are that the item held at the revision, given the stock-ins and stock-outs since, in the
 * order they were posted: `left` in stock, the rest per `use`. Without a stock-in in between, `left` is
 * simply the stock now.
 */
export function quantityLeft(stockNow: Decimal.Value, since: readonly LaterMovement[]): { atRevision: Decimal; left: Decimal; out: ReadonlyMap<string, Decimal> } {
  interface Taken { use: string; moved: Decimal; carried: Decimal; still: Decimal }
  interface State { stock: Decimal; left: Decimal; taken: ReadonlyMap<string, Taken> }
  const atRevision = new Decimal(stockNow).minus(sum(since.map((m) => signedQuantity(m.movementType, m.quantity))));
  const start: State = { stock: atRevision, left: Decimal.max(atRevision, 0), taken: new Map() };
  const end = since.reduce(({ stock, left, taken }: State, m): State => {
    const change = signedQuantity(m.movementType, m.quantity);
    const next = stock.plus(change);
    if (change.gte(0)) {
      const from = m.returns === undefined ? undefined : taken.get(m.returns);
      if (!from || from.moved.isZero()) return { stock: next, left, taken };
      const back = Decimal.min(from.still, from.carried.times(change).div(from.moved));
      return { stock: next, left: left.plus(back), taken: new Map([...taken, [m.returns!, { ...from, still: from.still.minus(back) }]]) };
    }
    const kept = next.lte(0) ? new Decimal(0) : left.times(next).div(stock);
    const carried = left.minus(kept);
    return { stock: next, left: kept, taken: new Map([...taken, [m.id, { use: m.use ?? SOLD, moved: change.negated(), carried, still: carried }]]) };
  }, start);
  const out = [...end.taken.values()].reduce((all, t) => new Map([...all, [t.use, (all.get(t.use) ?? new Decimal(0)).plus(t.still)]]), new Map<string, Decimal>());
  // The divisions leave a residue far below the 3 decimals of a quantity.
  const qty = (v: Decimal): Decimal => v.toDecimalPlaces(6);
  return { atRevision, left: qty(end.left), out: new Map([...out].map(([use, v]) => [use, qty(v)] as const).filter(([, v]) => !v.isZero())) };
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
const SALE_REFERENCES: readonly (string | null)[] = ['DeliveryOrder', 'SalesInvoice'];
/** Reference types are free text and null for a manual movement. */
const MANUAL_USE = 'manual';

const laterSelect = { id: true, movementType: true, quantity: true, valueDelta: true, referenceType: true, referenceId: true, createdAt: true } satisfies Prisma.StockMovementSelect;
type LaterRow = Prisma.StockMovementGetPayload<{ select: typeof laterSelect }>;

/** Largest gap between two unit costs that old rounding of unit costs explains. */
const UNIT_COST_TOLERANCE = new Decimal('0.01');
const unitValue = (m: { quantity: Prisma.Decimal; valueDelta: Prisma.Decimal }): Decimal => dec(m.valueDelta).abs().div(m.quantity.toString());

/** Sales return stock-in -> the delivery's stock-out it returns goods of, when it came back at the value it left with. */
async function returnedDeliveries(tx: Tx, returns: readonly LaterRow[]): Promise<ReadonlyMap<string, string>> {
  const lines = await tx.salesReturnItem.findMany({
    where: { stockMovementId: { in: returns.map((m) => m.id) } },
    select: { stockMovementId: true, salesInvoiceItem: { select: { deliveryOrderItem: { select: {
      stockMovement: { select: { id: true, quantity: true, valueDelta: true, isCancelled: true } },
    } } } } },
  });
  return new Map(lines.flatMap(({ stockMovementId, salesInvoiceItem }) => {
    const back = returns.find((m) => m.id === stockMovementId);
    const out = salesInvoiceItem.deliveryOrderItem?.stockMovement;
    if (!back || !out || out.isCancelled || out.quantity.isZero() || back.quantity.isZero()) return [];
    return unitValue(back).minus(unitValue(out)).abs().lte(UNIT_COST_TOLERANCE) ? [[back.id, out.id] as const] : [];
  }));
}

/** The movements since the revision for quantityLeft; null when goods came back and it is not certain which stock-out they left with. */
async function laterMovements(tx: Tx, rows: readonly LaterRow[]): Promise<LaterMovement[] | null> {
  const isOut = (m: LaterRow): boolean => signedQuantity(m.movementType, 1).isNegative();
  const matched = await returnedDeliveries(tx, rows.filter((m) => !isOut(m) && m.referenceType === 'SalesReturn'));
  const unclear = rows.some((m, i) => {
    const before = rows.slice(0, i).filter(isOut);
    // Nothing went out since the revision, so nothing of it can come back.
    if (isOut(m) || matched.has(m.id) || before.length === 0) return false;
    return m.referenceType === 'SalesReturn' || (m.referenceId !== null && before.some((o) => o.referenceId === m.referenceId));
  });
  if (unclear) return null;
  return rows.map((m) => ({
    id: m.id, movementType: m.movementType, quantity: m.quantity.toString(), returns: matched.get(m.id),
    ...(isOut(m) ? { use: SALE_REFERENCES.includes(m.referenceType) ? SOLD : m.referenceType ?? MANUAL_USE } : {}),
  }));
}

/** Whether a repair run settled the item's old COGS queue while goods of the revision were in stock. `rows` and `since` are the same movements. */
async function settledWhileHeld(tx: Tx, { createdAt }: RevisionJournal, itemId: string, atRevision: Decimal, rows: readonly LaterRow[], since: readonly LaterMovement[]): Promise<boolean> {
  return (await findRepairSettlements(tx, [itemId])).filter((s) => s.at > createdAt).some(({ at }) => {
    const before = since.filter((_, i) => rows[i].createdAt <= at);
    return quantityLeft(atRevision.plus(sum(before.map((m) => signedQuantity(m.movementType, m.quantity)))), before).left.gt(0);
  });
}

async function shareOf(tx: Tx, journal: RevisionJournal, item: StockItem, account: RevisionFacts['stock'][number], delta: Decimal): Promise<ItemShare | UnknownShare> {
  const moved = { itemId: item.id, movementType: { in: [...MOVES_STOCK] } };
  // A cancel moved goods at the average of its day and posted no COGS for them: neither in stock nor sold.
  const cancelled = await tx.stockMovement.count({
    where: { ...moved, isCancelled: true, createdAt: { lte: journal.createdAt }, updatedAt: { gt: journal.createdAt } },
  });
  if (cancelled > 0) return 'goods-cancelled';
  const rows = await tx.stockMovement.findMany({
    where: { ...moved, isCancelled: false, createdAt: { gt: journal.createdAt } }, orderBy: [{ createdAt: 'asc' }, { movementNumber: 'asc' }], select: laterSelect,
  });
  const since = await laterMovements(tx, rows);
  if (!since) return 'goods-returned';
  const { atRevision, left, out } = quantityLeft(item.currentStock.toString(), since);
  if (atRevision.lte(0)) return 'not-in-average';
  const usedBy = new Map([...out].filter(([use]) => use !== SOLD));
  // With all of it sold, the settlement and the sales took the whole amount to COGS, where a void-split takes it back.
  const isAllSold = left.isZero() && usedBy.size === 0;
  if (!isAllSold && (await settledWhileHeld(tx, journal, item.id, atRevision, rows, since))) return 'queue-settled';
  const inStock = delta.times(left).div(atRevision).toDecimalPlaces(2);
  // The part sold takes the rounding; without one the part used does.
  const used = out.has(SOLD) ? delta.times(sum([...usedBy.values()])).div(atRevision).toDecimalPlaces(2) : usedBy.size > 0 ? delta.minus(inStock) : new Decimal(0);
  return { item, ...account, delta, qtyAtRevision: atRevision, qtyLeft: left, inStock, sold: delta.minus(inStock).minus(used), used, usedBy };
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
  /** Manual journals on the payables of the Suppliers, other price revisions left out. */
  manual: readonly ManualAdjustmentJournal[];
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

/** A correction can carry an older date than its entry, so either being later counts. */
const correctionsOf = ({ date, createdAt }: RevisionJournal, { partyId, delta }: NonNullable<RevisionFacts['payable']>, manual: Readings['manual']): ManualAdjustmentJournal[] =>
  manual.filter((m) => m.partyId === partyId && dec(m.amount).times(delta).isNegative() && (m.date >= date || m.createdAt > createdAt));

async function manualJournalsOf(tx: Tx, journals: readonly RevisionJournal[]): Promise<ManualAdjustmentJournal[]> {
  const partyIds = [...new Set(journals.flatMap((j) => j.purchaseInvoiceRevision?.purchaseInvoice.partyId ?? []))];
  const found = await manualAdjustmentJournals(tx, 'AP', partyIds);
  const revisions = await tx.purchaseInvoiceRevision.findMany({ where: { journalEntryId: { in: found.map((m) => m.journalId) } }, select: { journalEntryId: true } });
  return found.filter((m) => !revisions.some((r) => r.journalEntryId === m.journalId));
}

async function factsOf(tx: Tx, journal: RevisionJournal, readings: Readings): Promise<RevisionFacts> {
  const ledger = await tx.accountingLedgerEntry.findMany({
    where: { referenceType: 'JournalEntry', referenceId: journal.id, isCancelled: false }, orderBy: { id: 'asc' }, select: { date: true, fiscalYearId: true },
  });
  const periods = [journal, ...ledger].map(({ date, fiscalYearId }) => ({ date, fiscalYearId }));
  const doubt = await doubtOf(tx, journal, readings);
  const lines = doubt ? null : readLines(journal, readings);
  if (!lines) return { journal, periods, doubt: doubt ?? 'unexpected-line', payable: null, stock: [], shares: [], unknown: null, settledBy: null, manual: [] };
  const shares = await sharesOf(tx, journal, lines.stock, readings.roleAccountId);
  const manual = lines.payable ? correctionsOf(journal, lines.payable, readings.manual) : [];
  const itemIds = (journal.purchaseInvoiceRevision?.purchaseInvoice.items ?? []).flatMap(({ inventoryItem }) => inventoryItem?.id ?? []);
  const settledBy = shares === 'queue-settled' ? settlingRuns((await findRepairSettlements(tx, itemIds)).filter((s) => s.at > journal.createdAt)) : null;
  return { journal, periods, doubt, ...lines, manual, settledBy, ...(typeof shares === 'string' ? { shares: [], unknown: shares } : { shares, unknown: null }) };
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
    manual: await manualJournalsOf(tx, journals),
  };
  const facts: RevisionFacts[] = [];
  for (const journal of journals) facts.push(await factsOf(tx, journal, readings));
  return facts;
}
