/**
 * Row locks and the stock-availability check for every writer of stock (E3-R3).
 *
 * LOCK ORDER (one order for the whole app, plan step 8 §2.2; a path that takes these in another
 * order can deadlock against one that follows it, and Postgres then aborts one of them with 40P01).
 * A path may skip a step it does not need but never go back to an earlier one:
 *   0. the `payments` rows it uses, changes or checks: deposits, credits, the source payment of a
 *      refund or overpayment credit, refunds. A Payment cancel claim (claimCancel) is part of this
 *      step. A parent before its children (a deposit before its refunds; a source payment before its
 *      overpayment credit and refunds): several parents in one SELECT ... ORDER BY id FOR UPDATE,
 *      their children after them in id order (never by comparing a parent's UUID with a child's: a
 *      parent can have the larger id). A Payment the path creates (refund, credit) is not locked;
 *   1. the document:
 *      - Customer side: the AR account row (lockArThenSalesInvoiceInTx), then `sales_invoices` in id
 *        order, then `delivery_orders` headers in id order (invoice cancel), then the document's own
 *        row, cancel claim or number lock (return, adjustment; RN / ARJ);
 *      - Supplier side, in this fixed order:
 *        1a. `purchase_invoices` rows (the PI cancelled, revised, paid or returned), in id order;
 *        1b. `goods_receipts` headers (the STT billed, cancelled, a landed-cost target or returned),
 *            in id order, STTs of other Suppliers included;
 *        1c. `goods_receipt_items` whose billed / returned qty changes, in id order;
 *        1d. the `purchase_orders` header, then its `purchase_order_items` in id order
 *            (purchasing/purchaseOrderLocks.ts);
 *        1e. the document's own number lock (STT, RB);
 *        the AP account row stays in step 4, after the PIs;
 *      - any other document: its header row lock or cancel claim (claimCancel, SELECT ... FOR
 *        UPDATE), and a document-number advisory lock taken for the document itself (STT, ST, SO, ...);
 *   2. lockInventoryRows, ONCE per transaction, with every item the operation touches (old and new
 *      items of an edit, both warehouses of a transfer);
 *   3. payment, stock movement and journal numbers (generateDocumentNumber 'PAY' / 'SM' / 'JV' /
 *      'ARJ'); an overpayment credit takes its second PAY number here;
 *   4. the other account rows that posting a journal locks, in account id order (postJournal,
 *      applyAccountImpacts, voidJournalInTx); an account row already locked in step 1 (AR) is skipped.
 * The fiscal-year share lock of the period guards may come before step 1 or 2: it only conflicts
 * with a year close, which takes no stock lock. No path may lock AR while it holds item rows unless
 * it locked AR first. Delivery notes are documents of the invoice that bills them (sales invoice
 * submit and cancel lock them in id order before any item or account). The Idempotency-Key claim
 * (PR-8.C3) is written outside the document transaction and is not part of this order.
 *
 * Step 12 (delivery cost, accrual, closing the rest), the same order read for these paths:
 *   AR row -> `sales_invoices` -> `delivery_orders`, each in id order -> items -> document and journal
 *   numbers -> all other accounts, once, in id order.
 * - A path that posts more than one journal (a note with a backdated accrual, an edit with a value
 *   true-up, an Invoice with an accrual refresh) works out every account first and calls
 *   lockPostingAccounts (services/ledger/postingLocks.ts) once: number series, then the union of the
 *   accounts. Cost, accrual and close-VAT journals pass fixed numbers (entryNumber).
 * - Postings take the fiscal year and period lock rows FOR SHARE, also after a note. Whoever holds one
 *   of them FOR UPDATE (month lock, year close, reopen) locks no note, Invoice or item in that
 *   transaction; the month accrual therefore runs in transactions of its own before the lock.
 *
 * Applied (each PR that moves a path onto this order updates its line; "not yet" marks the gap):
 * - STT submit 1d -> 1e -> 2; STT cancel claim 1b -> 1d (PO lines) -> 2; PI submit 1b -> 1c -> 1d
 *   (PO lines) -> 2; PI cancel claim 1a -> 1b -> 1c -> 2; price revision 1a -> 1b -> 1c -> 2 (its downward credit,
 *   PR-8.P9: -> PAY number 3 -> accounts, the credit created, not locked); purchase return
 *   1a -> 1b -> 1c -> 1e -> 2; purchase return cancel 0 (its credit payment) -> 1a -> claim -> 1b ->
 *   1c -> 2; PO cancel / close / edit 1d. The PI number is still taken after lockInventoryRows (only
 *   PI submit takes that series, so there is no cycle).
 * - Pay: its Supplier's open PIs (1a, id order) -> PAY number (+ the PAY number of an overpayment
 *   credit) -> journal (cash, AP, VENDOR_DEPOSIT in id order) -> allocations and the party opening -> the credit,
 *   created, not locked (services/paymentSubmit.ts, PR-8.P4), so a purchase return that holds its PI
 *   and then takes a PAY number for a Supplier credit, or posts to AP, waits for it instead of
 *   deadlocking.
 * - Receive: AR -> the chosen sales invoices (or, without a choice, every open invoice of the
 *   Customer) in id order -> allocation plan -> PAY number (+ the PAY number of an overpayment
 *   credit, PR-8.P4) -> journal (cash, CUSTOMER_DEPOSIT in id order) -> allocations -> the credit,
 *   created, not locked (services/paymentSubmit.ts lockAndPlanAllocation).
 * - Receive / Pay cancel: the payment's cancel claim (0) -> its overpayment credits (0, children, id
 *   order: lockPaymentCreditsInTx, PR-8.P4) -> the price revision credits of the purchase invoices
 *   it settles (0, id order: lockRevisionCreditsInTx, PR-8.P9) -> AR -> the sales invoices it settles
 *   in id order, or the purchase invoices it settles in id order (1a) -> journal void and revision
 *   credit release journal (accounts, locked together in id order) -> allocation reversal and the
 *   party opening -> credit release (party) (services/paymentCancel.ts, services/paymentAllocation.ts
 *   lockPaymentReversalInTx, PR-8.P3b).
 * - Customer / Vendor refund: source payment (0) -> AR -> the sales invoices the source still
 *   settles, in id order, or the purchase invoices it still settles in id order (1a) -> PAY number ->
 *   journal (accounts) -> reopened invoices and the party opening (services/paymentRefund.ts
 *   lockRefundSourceInTx, PR-8.P3a customer, PR-8.P5 vendor), so it cannot cycle with a Receive / Pay
 *   on AR or the PIs and the PAY number of the month.
 * - Refund cancel: source payment (0, the parent) -> the refund's cancel claim (0, the child) -> AR ->
 *   the sales invoices it reopened in id order, or those purchase invoices in id order (1a) ->
 *   journal void (accounts) -> invoices settled again -> the party opening taken again
 *   (services/paymentCancel.ts, services/paymentRefund.ts cancelPaymentRefundInTx, PR-8.P5).
 * - Deposit apply: deposit (0) -> AR -> SI (Customer), or PI (1a) (Supplier) -> JV number -> accounts
 *   (services/depositSettlement.ts).
 * - Deposit offset: deposit (0) -> AR -> SI in id order (Customer), or PI in id order (1a)
 *   (Supplier) -> JV numbers -> accounts (services/depositSettlement.ts offsetDepositInTx, PR-8.D2).
 *   An offset to chosen invoices locks those; a FIFO offset locks every open invoice of the party
 *   dated on or before the offset before it reads and picks any, so its choice is never stale.
 * - Deposit apply / offset cancel: deposit (0) -> AR -> SI (Customer), or deposit (0) -> the price
 *   revision credits of the invoice (0, PR-8.P9) -> PI (1a) (Supplier) -> application claim ->
 *   journal void and revision credit release journal (accounts, together in id order)
 *   (services/depositSettlement.ts).
 * - Deposit refund: deposit (0) -> PAY number -> accounts; the refund Payment is created, not locked.
 *   With an offset in the same request: deposit (0) -> AR -> SI in id order (Customer), or PI in id
 *   order (1a) (Supplier) -> the refund's PAY number -> the offset's JV numbers -> accounts.
 *   Its cancel: deposit (0) -> the refund Payment (0, child) -> claim -> journal void (accounts)
 *   (services/depositSettlement.ts, PR-8.D3a).
 * - Sales return submit: AR -> SI -> items -> numbers -> the accounts of its journals and of a
 *   negative-stock settlement, once, before the stock comes in; the money received on the invoice
 *   (allocations, Uang Muka applications) is read after AR -> SI (services/salesReturnPlan.ts, PR-8.R2);
 *   its Customer credit is created (services/depositCredit.ts), not locked.
 * - Sales return cancel: its credit payment (0) -> AR -> SI -> claim -> items -> the accounts of both
 *   journals and of a value true-up, once
 *   (services/salesReturnCancel.ts, PR-8.D4), so a deposit apply of the credit (deposit (0) -> AR)
 *   waits for it instead of deadlocking.
 * - Sales invoice submit: AR, also without a note -> delivery notes in id order -> SI number -> the other
 *   accounts, once. Sales invoice cancel:
 *   AR -> SI -> claim -> delivery notes in id order -> items -> accounts.
 * - AR adjustment (close remainder, PR-8.P8) and its cancel: AR -> SI -> ARJ number -> accounts
 *   (services/arAdjustment.ts). The sales invoice cancel and the sales return submit read the active
 *   adjustments under their own AR -> SI locks.
 * - Any journal on AR that takes its own JV number (manual, import, recurring, the AR party opening):
 *   AR -> JV number -> the other accounts (services/ledger/postJournal.ts, PR-8.D1b), since the
 *   Customer deposit apply, invoice cancel and return cancel hold AR when they take a JV number.
 *   A transaction that posts several journals (the journal import, the system account remap) takes
 *   AR before its first JV number (lockArAccounts), since each number stays locked until commit.
 *
 * The rows are locked FOR NO KEY UPDATE, the lock a plain UPDATE of current_stock takes: stock
 * writers still exclude each other and the item master edit (FOR UPDATE), but a document line that
 * only references the item (FK check, FOR KEY SHARE) neither waits for nor blocks a posting.
 *
 * Stock available is per warehouse (inventory_stocks); inventory_items.current_stock is the total
 * across warehouses and is used only for legacy movements that have no warehouse.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError, STOCK_BUSY, STOCK_BUSY_MESSAGE } from '../../utils/errors';
import { isLockTimeout } from '../../utils/periodGuard';
import { getWarehouseStockMap } from '../../utils/warehouseStock';
import { logger } from '../../lib/logger';

type Tx = Prisma.TransactionClient;

/** Error code (400): a warehouse holds less than the operation takes out. */
export const STOCK_INSUFFICIENT = 'STOCK_INSUFFICIENT';
/** Error code (409): another posting held the item rows past STOCK_LOCK_WAIT_MS (or deadlocked); retry. */
export { STOCK_BUSY };
/** How long lockInventoryRows waits for rows held by another posting before STOCK_BUSY. */
export const STOCK_LOCK_WAIT_MS = 5000;

/** Stock an operation takes out of one warehouse; warehouseId null only for legacy movements. */
export interface StockNeed {
  itemId: string;
  warehouseId: string | null;
  quantity: Decimal.Value;
}

export interface LockedItem {
  id: string;
  name: string;
  unit: string;
  isActive: boolean;
  accountId: string | null;
  /** Total across warehouses. */
  currentStock: Decimal;
  averageCost: Decimal;
  /** Value ledger book value (E3-R6): Σ active value_delta of the item. */
  stockValue: Decimal;
}

export interface LockedStock {
  itemId: string;
  warehouseId: string;
  currentStock: Decimal;
}

export interface LockedInventory {
  /** Locked items by id; an id that does not exist is absent. */
  items: Map<string, LockedItem>;
  /** Locked warehouse rows by stockKey(itemId, warehouseId). */
  stocks: Map<string, LockedStock>;
}

/** A stock shortage found by assertStockAvailable. */
export interface StockShortage {
  itemId: string;
  itemName: string;
  unit: string;
  /** null: checked against the item total (legacy movement without a warehouse). */
  warehouseId: string | null;
  warehouseName: string | null;
  available: Decimal;
  needed: Decimal;
}

export interface AssertStockOptions {
  /** The caller already passed negativeStockGate (inventory.negative_stock + reason). */
  allowNegative?: boolean;
  reason?: string | null;
  /** Where the check runs, for the bypass and legacy logs (e.g. 'goodsReceipt.cancel'). */
  context: string;
  userId?: string;
  /** The stock is needed to reverse an earlier inbound (edit or cancel): words the message so. */
  reversal?: boolean;
  /** Builds the error for the first shortage, for paths whose clients read their own code. */
  error?: (shortage: StockShortage) => BusinessError;
}

export const stockKey = (itemId: string, warehouseId: string) => `${itemId}::${warehouseId}`;

const formatQty = (d: Decimal) => d.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 3 });

/** Runs `fn` with lock_timeout bounded by STOCK_LOCK_WAIT_MS and puts the caller's value back. */
async function withStockLockWait<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const before = await tx.$queryRaw<{ lock_timeout?: string }[]>`SELECT current_setting('lock_timeout') AS lock_timeout`;
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${STOCK_LOCK_WAIT_MS}ms`}, true)`;
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    throw new BusinessError(STOCK_BUSY_MESSAGE, STOCK_BUSY, 409);
  }
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${before[0]?.lock_timeout ?? '0'}, true)`;
  return result;
}

/**
 * Locks the item rows (ORDER BY id FOR NO KEY UPDATE), creates the (item, warehouse) rows that do not
 * exist yet (ON CONFLICT DO NOTHING) so they can be locked too, then locks those rows (ORDER BY id).
 * Call it once per transaction, before the first stock write and before any SM/JV number or
 * account lock (see LOCK ORDER above). Idempotent within a transaction. The returned rows are read
 * after the locks, so callers read stock and average cost from here, not from an earlier read.
 * Pairs whose item or warehouse does not exist are skipped; the caller reports them.
 * createMissing: false locks only the pairs that already have a row and leaves the others out of
 * `stocks` (stock 0): for a reader of many items, such as an opname count, that writes few. The
 * item lock still serializes them, and the writer creates the row when it moves stock.
 */
export async function lockInventoryRows(
  tx: Tx,
  rows: { itemIds: string[]; pairs?: { itemId: string; warehouseId: string }[]; createMissing?: boolean },
): Promise<LockedInventory> {
  const pairs = rows.pairs ?? [];
  const itemIds = [...new Set([...rows.itemIds, ...pairs.map((p) => p.itemId)])].sort();
  if (itemIds.length === 0) return { items: new Map(), stocks: new Map() };

  return withStockLockWait(tx, async () => {
    await tx.$queryRaw`SELECT id FROM inventory_items WHERE id = ANY(${itemIds}::text[]) ORDER BY id FOR NO KEY UPDATE`;
    const itemRows = await tx.inventoryItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, name: true, unit: true, isActive: true, accountId: true, currentStock: true, averageCost: true, stockValue: true },
    });
    const items = new Map<string, LockedItem>(itemRows.map((i) => [i.id, {
      ...i,
      currentStock: new Decimal(i.currentStock.toString()),
      averageCost: new Decimal(i.averageCost.toString()),
      stockValue: new Decimal(i.stockValue.toString()),
    }]));

    const warehouseIds = [...new Set(pairs.map((p) => p.warehouseId))];
    const known = new Set((await tx.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true } })).map((w) => w.id));
    const wanted = [...new Map(pairs
      .filter((p) => items.has(p.itemId) && known.has(p.warehouseId))
      .map((p) => [stockKey(p.itemId, p.warehouseId), p])).values()];
    const stocks = new Map<string, LockedStock>();
    if (wanted.length === 0) return { items, stocks };

    if (rows.createMissing !== false) {
      await tx.inventoryStock.createMany({
        data: wanted.map((p) => ({ itemId: p.itemId, warehouseId: p.warehouseId, currentStock: 0 })),
        skipDuplicates: true,
      });
    }
    const where = { OR: wanted.map((p) => ({ itemId: p.itemId, warehouseId: p.warehouseId })) };
    const ids = (await tx.inventoryStock.findMany({ where, select: { id: true } })).map((r) => r.id);
    if (ids.length === 0) return { items, stocks };
    await tx.$queryRaw`SELECT id FROM inventory_stocks WHERE id = ANY(${ids}::text[]) ORDER BY id FOR NO KEY UPDATE`;
    for (const r of await tx.inventoryStock.findMany({ where, select: { itemId: true, warehouseId: true, currentStock: true } })) {
      stocks.set(stockKey(r.itemId, r.warehouseId), { ...r, currentStock: new Decimal(r.currentStock.toString()) });
    }
    return { items, stocks };
  });
}

/** Sums the needs per (item, warehouse); quantities <= 0 take nothing out and are dropped. */
export function sumStockNeeds(needs: StockNeed[]): StockNeed[] {
  const byKey = new Map<string, { itemId: string; warehouseId: string | null; quantity: Decimal }>();
  for (const n of needs) {
    const qty = new Decimal(n.quantity);
    if (qty.lte(0)) continue;
    const key = `${n.itemId}::${n.warehouseId ?? ''}`;
    const prev = byKey.get(key);
    byKey.set(key, { itemId: n.itemId, warehouseId: n.warehouseId, quantity: prev ? prev.quantity.plus(qty) : qty });
  }
  return [...byKey.values()];
}

function shortageError(s: StockShortage, reversal: boolean): BusinessError {
  const where = s.warehouseName ?? 'semua gudang';
  const available = formatQty(s.available);
  const needed = formatQty(s.needed);
  return new BusinessError(
    reversal
      ? `Stok '${s.itemName}' di ${where} tidak cukup untuk pembalikan: tersedia ${available} ${s.unit}, dibutuhkan ${needed} ${s.unit}.`
      : `Stok '${s.itemName}' di ${where} tidak cukup: tersedia ${available} ${s.unit}, dibutuhkan ${needed} ${s.unit}.`,
    STOCK_INSUFFICIENT,
  );
}

/** Available stock for each summed need: per warehouse, or the item total for a legacy null warehouse. */
async function availableFor(tx: Tx, needs: StockNeed[]): Promise<Decimal[]> {
  const pairs = needs.filter((n): n is StockNeed & { warehouseId: string } => n.warehouseId !== null);
  const perWarehouse = await getWarehouseStockMap(tx, pairs.map((n) => ({ itemId: n.itemId, warehouseId: n.warehouseId })));
  const legacyIds = needs.filter((n) => n.warehouseId === null).map((n) => n.itemId);
  const totals = legacyIds.length === 0
    ? new Map<string, Decimal>()
    : new Map((await tx.inventoryItem.findMany({ where: { id: { in: legacyIds } }, select: { id: true, currentStock: true } }))
      .map((i) => [i.id, new Decimal(i.currentStock.toString())]));
  return needs.map((n) => n.warehouseId === null
    ? totals.get(n.itemId) ?? new Decimal(0)
    : new Decimal(perWarehouse.get(stockKey(n.itemId, n.warehouseId)) ?? 0));
}

async function describeShortage(tx: Tx, need: StockNeed, available: Decimal): Promise<StockShortage> {
  const item = await tx.inventoryItem.findUnique({ where: { id: need.itemId }, select: { name: true, unit: true } });
  const wh = need.warehouseId ? await tx.warehouse.findUnique({ where: { id: need.warehouseId }, select: { name: true } }) : null;
  return {
    itemId: need.itemId,
    itemName: item?.name ?? need.itemId,
    unit: item?.unit ?? '',
    warehouseId: need.warehouseId,
    warehouseName: need.warehouseId ? wh?.name ?? need.warehouseId : null,
    available,
    needed: new Decimal(need.quantity),
  };
}

/**
 * Sums the needs per (item, warehouse) and compares them with the stock the transaction sees now
 * (call it after lockInventoryRows, so the figures cannot change before commit). Throws
 * STOCK_INSUFFICIENT for the first shortage, unless opts.allowNegative: then every shortage is
 * logged with opts.context and the reason. A need without a warehouse (legacy movement) is checked
 * against the item total and logged.
 */
export async function assertStockAvailable(tx: Tx, needs: StockNeed[], opts: AssertStockOptions): Promise<void> {
  const summed = sumStockNeeds(needs);
  if (summed.length === 0) return;
  const available = await availableFor(tx, summed);
  for (const [i, need] of summed.entries()) {
    if (need.warehouseId === null) {
      logger.warn({ context: opts.context, itemId: need.itemId }, 'Stock check of a movement without a warehouse uses the item total');
    }
    if (available[i].gte(need.quantity)) continue;
    const shortage = await describeShortage(tx, need, available[i]);
    if (!opts.allowNegative) throw opts.error ? opts.error(shortage) : shortageError(shortage, opts.reversal === true);
    logger.warn(
      {
        context: opts.context, userId: opts.userId, reason: opts.reason, itemId: need.itemId, warehouseId: need.warehouseId,
        available: shortage.available.toNumber(), needed: shortage.needed.toNumber(),
      },
      'Stock check bypassed: negative stock allowed',
    );
  }
}
