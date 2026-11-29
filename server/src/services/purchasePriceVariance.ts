/**
 * Purchase price variance (E3-R10): the one rule for a purchase value change that lands on goods
 * already received. The part of the change that belongs to goods still in stock re-values the item
 * (a Revaluation row adjusting the receipt movement, which is never rewritten); the part that
 * belongs to goods already gone, or that stock cannot absorb, goes to the mapped
 * PURCHASE_PRICE_VARIANCE account (5.11). Purchase invoice, price revision, landed cost voucher and
 * purchase return use this module and this account only (owner decision step 7 #12).
 *
 * Stock basis: the item's global stock under the lock (weighted average over all warehouses, I-43,
 * step 6 decision #17), shared by every line of one document for that item, so two lines of the
 * same item never count the same stock twice. Two documents over stock that has already mixed can
 * (known limit of the E3-R10 formula min(qty, max(stock, 0)) on a global average).
 *
 * A reversal after goods went out (cancel of the invoice, revision, voucher or return) is not made
 * here: it stays with the step 6 true-up to COGS (reversalValueJournal.ts).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { lockInventoryRows } from './inventory/stockLocks';
import { postRevaluation, type PostedRevaluation } from './inventory/inventoryLedger';
import { revaluationSplit, VALUE_DP } from './inventory/inventoryValueMath';
import { postableMappedAccount } from './ledger/systemRoleAccounts';
import type { MappedAccount } from './systemAccounts';

type Tx = Prisma.TransactionClient;

/** Stock quantities are NUMERIC(15,3). */
const QTY_DP = 3;

export type PurchaseVarianceReference = 'PurchaseInvoice' | 'PurchaseRevision' | 'PurchaseLandedCost';

export interface VarianceLineInput {
  /** Signed value change of the line (2 dp): + the goods cost more than booked, − less. */
  delta: Decimal.Value;
  /** The physical quantity the change is spread over (stock unit, > 0), e.g. the receipt qty a PI line covers. */
  qtyBasis: Decimal.Value;
}

export interface VarianceSplit {
  /** Part for the goods still in stock: the Revaluation delta (2 dp). */
  toStock: Decimal;
  /** delta − toStock: the part for goods already gone, to PURCHASE_PRICE_VARIANCE. */
  toVariance: Decimal;
}

/**
 * Splits the value change of every line of one document for one item. The stock capacity
 * min(Σ qtyBasis, max(stock, 0)) is shared by the lines in proportion to qtyBasis (3 dp, rounded
 * down, the rounding rest to the last line); line i keeps toStock = round(delta × capacity_i /
 * qtyBasis_i, 2) and the rest goes to variance. Pure: the caller passes the locked stock.
 */
export function splitPriceVariance(i: { lines: readonly VarianceLineInput[]; stock: Decimal.Value }): VarianceSplit[] {
  const lines = i.lines.map((l, index) => ({ delta: lineDelta(l.delta, index), qtyBasis: lineQty(l.qtyBasis, index) }));
  if (lines.length === 0) return [];
  const stock = new Decimal(i.stock);
  if (!stock.isFinite()) throw new Error('splitPriceVariance: stock must be a finite amount');

  const totalQty = lines.reduce((sum, l) => sum.plus(l.qtyBasis), new Decimal(0));
  const capacity = Decimal.min(totalQty, Decimal.max(stock, 0));
  let given = new Decimal(0);
  return lines.map((l, index) => {
    const last = index === lines.length - 1;
    const share = last
      ? Decimal.min(capacity.minus(given), l.qtyBasis)
      : capacity.times(l.qtyBasis).div(totalQty).toDecimalPlaces(QTY_DP, Decimal.ROUND_DOWN);
    given = given.plus(share);
    const toStock = share.eq(l.qtyBasis)
      ? l.delta
      : l.delta.times(share).div(l.qtyBasis).toDecimalPlaces(VALUE_DP, Decimal.ROUND_HALF_UP);
    return { toStock: unsignedZero(toStock), toVariance: unsignedZero(l.delta.minus(toStock)) };
  });
}

/** −0 (a negative delta times a 0 share) reads as 0 in journals and snapshots. */
const unsignedZero = (d: Decimal): Decimal => (d.isZero() ? new Decimal(0) : d);

function lineDelta(value: Decimal.Value, index: number): Decimal {
  const delta = new Decimal(value);
  if (!delta.isFinite() || delta.decimalPlaces() > VALUE_DP) {
    throw new Error(`splitPriceVariance: line ${index} delta must be an amount of at most 2 decimals`);
  }
  return delta;
}

function lineQty(value: Decimal.Value, index: number): Decimal {
  const qty = new Decimal(value);
  if (!qty.isFinite() || qty.lte(0)) throw new Error(`splitPriceVariance: line ${index} qtyBasis must be above 0`);
  return qty;
}

export interface PurchaseVarianceLine extends VarianceLineInput {
  /** The receipt movement whose value the line changes (Revaluation.adjusts_movement_id). */
  adjustsMovementId: string | null;
  notes?: string | null;
  /**
   * The line's own reference type, when one document posts two kinds for one item in one split
   * (an invoice's STT lines and its cross-Supplier landed-cost targets); the input's otherwise.
   */
  referenceType?: PurchaseVarianceReference;
}

export interface PurchaseVarianceInput {
  itemId: string;
  lines: readonly PurchaseVarianceLine[];
  referenceType: PurchaseVarianceReference;
  referenceId: string;
  referenceNumber: string;
  date: Date;
  fiscalYearId: string;
  userId: string;
}

export interface PostedVarianceLine {
  /** What moved stock_value: the caller's inventoryAccountFor(item) amount (signed). */
  inventory: Decimal;
  /** toVariance plus the Revaluation's toCogs (a decrease beyond stock_value), to PURCHASE_PRICE_VARIANCE. */
  variance: Decimal;
  /** null when the line had no part for stock (no Revaluation row; the ledger refuses a 0 delta). */
  revaluation: PostedRevaluation | null;
}

export interface PostedPurchaseVariance {
  /** Σ inventory of the lines. */
  inventory: Decimal;
  /** Σ variance of the lines; inventory + variance = Σ delta. */
  variance: Decimal;
  /** In posting order (increases first). */
  revaluations: PostedRevaluation[];
  /** Per input line, in input order. */
  lines: PostedVarianceLine[];
}

/**
 * Posts the price variance of one item of one document: call it after lockInventoryRows (the
 * relock here is idempotent and only reads the stock under that lock), once per item per document,
 * with every line of that item. Each line with a stock part gets one Revaluation (delta = toStock,
 * adjusting its receipt movement); a decrease beyond stock_value goes to the line's variance, so
 * nothing of a purchase change reaches COGS here. The caller journals `inventory` to
 * inventoryAccountFor(item) and `variance` to purchaseVarianceAccount, and keeps its own period
 * guard.
 *
 * Increases post before decreases, so the totals do not depend on the order of the lines: a
 * decrease is clipped at stock_value only after every increase of the document has landed. The
 * split is worked out here on a running stock_value (revaluationSplit, the rule postRevaluation
 * applies), and a line whose stock part stock_value cannot take at all writes no Revaluation.
 */
export async function postPurchaseVarianceInTx(tx: Tx, i: PurchaseVarianceInput): Promise<PostedPurchaseVariance> {
  const locked = await lockInventoryRows(tx, { itemIds: [i.itemId] });
  const item = locked.items.get(i.itemId);
  if (!item) throw new BusinessError('Item stok tidak ditemukan.');
  const splits = splitPriceVariance({ lines: i.lines, stock: item.currentStock });
  const order = splits.map((_, index) => index);
  order.sort((a, b) => Number(splits[a].toStock.lt(0)) - Number(splits[b].toStock.lt(0)) || a - b);

  const lines = new Array<PostedVarianceLine>(splits.length);
  let stockValue = item.stockValue;
  for (const index of order) {
    const split = splits[index];
    const line = i.lines[index];
    const planned = split.toStock.isZero()
      ? { toInventory: new Decimal(0), toCogs: new Decimal(0) }
      : revaluationSplit(item.currentStock, stockValue, split.toStock);
    if (planned.toInventory.isZero()) {
      lines[index] = { inventory: new Decimal(0), variance: split.toVariance.plus(split.toStock), revaluation: null };
      continue;
    }
    const revaluation = await postRevaluation(tx, {
      itemId: i.itemId, date: i.date, fiscalYearId: i.fiscalYearId, createdById: i.userId, delta: split.toStock,
      referenceType: line.referenceType ?? i.referenceType, referenceId: i.referenceId, referenceNumber: i.referenceNumber,
      adjustsMovementId: line.adjustsMovementId, notes: line.notes ?? null,
    });
    if (!revaluation.valueDelta.eq(planned.toInventory)) {
      throw new Error(`postPurchaseVarianceInTx: revaluation moved ${revaluation.valueDelta.toString()}, expected ${planned.toInventory.toString()}`);
    }
    stockValue = stockValue.plus(revaluation.valueDelta);
    lines[index] = { inventory: revaluation.valueDelta, variance: split.toVariance.plus(revaluation.toCogs), revaluation };
  }
  return {
    inventory: lines.reduce((sum, l) => sum.plus(l.inventory), new Decimal(0)),
    variance: lines.reduce((sum, l) => sum.plus(l.variance), new Decimal(0)),
    revaluations: order.flatMap((index) => {
      const { revaluation } = lines[index];
      return revaluation ? [revaluation] : [];
    }),
    lines,
  };
}

/** The mapped PURCHASE_PRICE_VARIANCE account; unmapped, a group or inactive is refused (400). */
export function purchaseVarianceAccount(tx: Tx): Promise<MappedAccount> {
  return postableMappedAccount(tx, 'PURCHASE_PRICE_VARIANCE');
}
