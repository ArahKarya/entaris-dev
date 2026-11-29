/**
 * Stock as of the end of a business day (plan step 6 §2.5; E3-R11, E3-R15). The one as-of rule: the
 * stock count (routes/stockOpname.ts), the per-warehouse snapshot (services/stockSnapshot.ts) and the
 * valued stock card (GET /inventory/items/:id/stock-card) all read it.
 *
 * Forward-summing movements is wrong (opening balances and some legacy adjustments have no
 * movement row), so the quantity anchors on the live inventory_stocks row and walks back:
 *   qty as of D = live − Σ signed active movements dated on or after the start of D + 1
 * where D + 1 starts at businessDayRange(D).lt (WIB midnight, utils/businessDate.ts), never at the
 * server's local midnight. In / AdjustmentIn / TransferIn add stock, Out / AdjustmentOut /
 * TransferOut take it; a Revaluation row moves value only and a cancelled row moved nothing (its
 * reversal already put the live row back), so both stay out.
 *
 * Value (PR-6.13c) walks back the same way on the value ledger: value as of D = live stock_value −
 * Σ value_delta of the active rows after D (Revaluation rows included). Under ledger invariant (a)
 * that equals Σ value_delta up to D, and today's figure is the live book exactly. Value is per item
 * (I-43); a warehouse holds the share of it its quantity holds (splitValueByWarehouse), so a
 * transfer (value_delta 0) moves value between warehouses without changing the item's.
 * Before an item's ValuationBaseline (the value-ledger migration's opening row, owner decision #19)
 * the walk would show values the ledger never held, so no value is returned for such a day
 * (VALUATION_BEFORE_BASELINE); the quantity still is.
 *
 * The functions only read. A writer that acts on the figure (the count) calls lockInventoryRows
 * for the items first (LOCK ORDER in stockLocks.ts), so no movement can commit between the read
 * and its write; a report reads inside one RepeatableRead transaction instead.
 */
import type { Prisma, StockMovementType } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { addDays, businessDayOf, businessDayRange } from '../../utils/businessDate';
import { UNIT_COST_DP, VALUATION_BASELINE_REFERENCE, VALUE_DP } from './inventoryValueMath';
import { stockKey } from './stockLocks';

type Db = Prisma.TransactionClient;

/** Movement types that add stock to their warehouse. */
export const QTY_IN_TYPES: readonly StockMovementType[] = ['In', 'AdjustmentIn', 'TransferIn'];
/** Movement types that take stock out of their warehouse. Listed, not "not inbound": Revaluation moves no quantity. */
export const QTY_OUT_TYPES: readonly StockMovementType[] = ['Out', 'AdjustmentOut', 'TransferOut'];

/** The quantity a movement added to its warehouse (negative for an outbound one, 0 for Revaluation). */
export function signedQuantity(type: StockMovementType, quantity: Decimal.Value): Decimal {
  if (QTY_IN_TYPES.includes(type)) return new Decimal(quantity);
  if (QTY_OUT_TYPES.includes(type)) return new Decimal(quantity).negated();
  return new Decimal(0);
}

export interface WarehouseQtyQuery {
  warehouseIds: readonly string[];
  /** Limits the result to these items; omitted, every item with a live row or a later movement. */
  itemIds?: readonly string[];
  /** Business day (YYYY-MM-DD), inclusive. */
  day: string;
}

/**
 * Quantity per (item, warehouse) as of the end of `day`, keyed by stockKey(itemId, warehouseId).
 * Every pair with a live row or an active movement after the day is present, also at 0.
 */
export async function qtyAsOfByWarehouse(db: Db, q: WarehouseQtyQuery): Promise<Map<string, Decimal>> {
  const result = new Map<string, Decimal>();
  if (q.warehouseIds.length === 0 || q.itemIds?.length === 0) return result;
  const warehouseId = { in: [...q.warehouseIds] };
  const itemId = q.itemIds ? { in: [...q.itemIds] } : undefined;

  const [live, later] = await Promise.all([
    db.inventoryStock.findMany({ where: { warehouseId, itemId }, select: { itemId: true, warehouseId: true, currentStock: true } }),
    db.stockMovement.groupBy({
      by: ['warehouseId', 'itemId', 'movementType'],
      where: { warehouseId, itemId, isCancelled: false, date: { gte: businessDayRange(q.day).lt } },
      _sum: { quantity: true },
    }),
  ]);
  for (const row of live) result.set(stockKey(row.itemId, row.warehouseId), new Decimal(row.currentStock.toString()));
  for (const row of later) {
    if (!row.warehouseId) continue;
    const key = stockKey(row.itemId, row.warehouseId);
    const added = signedQuantity(row.movementType, row._sum.quantity?.toString() ?? 0);
    // Undo what the later movement did: an inbound one comes off, an outbound one goes back on.
    result.set(key, (result.get(key) ?? new Decimal(0)).minus(added));
  }
  return result;
}

/**
 * Quantity of each item in one warehouse as of the end of `day`: every requested item is present
 * (0 when the warehouse never held it).
 */
export async function qtyAsOf(
  db: Db,
  q: { warehouseId: string; itemIds: readonly string[]; day: string },
): Promise<Map<string, Decimal>> {
  const byPair = await qtyAsOfByWarehouse(db, { warehouseIds: [q.warehouseId], itemIds: q.itemIds, day: q.day });
  return new Map(q.itemIds.map((id) => [id, byPair.get(stockKey(id, q.warehouseId)) ?? new Decimal(0)]));
}

// ── Value as of a day (PR-6.13c) ─────────────────────────────────────────────

/** Value status of an item on a day before its ValuationBaseline: the quantity is returned, the value is not. */
export const VALUATION_BEFORE_BASELINE = 'VALUATION_BEFORE_BASELINE';

/**
 * Business day each item's value is known from: the day of its latest active ValuationBaseline row.
 * An item without one (its value is explained by its movements alone) is absent: known on every day.
 * The latest, not the first: production gets one row per item from the migration, and a later one
 * (e3-value-baseline --apply, dev/staging only) exists because the ledger did not explain the book
 * value, so the walk-back before it is not the book value either. Same start as the replay
 * (weightedAverageReplay, from the last baseline).
 */
export async function valuationBaselineDays(db: Db, itemIds?: readonly string[]): Promise<Map<string, string>> {
  if (itemIds?.length === 0) return new Map();
  const rows = await db.stockMovement.groupBy({
    by: ['itemId'],
    where: {
      itemId: itemIds ? { in: [...itemIds] } : undefined,
      movementType: 'Revaluation', referenceType: VALUATION_BASELINE_REFERENCE, isCancelled: false,
    },
    _max: { date: true },
  });
  return new Map(rows.flatMap((r) => (r._max.date ? [[r.itemId, businessDayOf(r._max.date)] as const] : [])));
}

/** The value of an item is known as of the end of `day` when the day is not before its baseline day. */
export function valueKnownOn(baselineDay: string | undefined, day: string): boolean {
  return baselineDay === undefined || baselineDay <= day;
}

export interface WarehouseValueSplit {
  /** Per warehouse: its share of the value, or null when the item holds no stock to share it by. */
  values: Map<string, Decimal | null>;
  /** Value no warehouse holds: all of it at stock <= 0, else what an item vs warehouse drift leaves. */
  unassigned: Decimal;
}

/**
 * Splits an item's value over its warehouses by quantity share, at 2 dp. When the warehouses hold
 * exactly the item's stock the cents left by rounding go to the warehouse holding the most (ties by
 * id), so the shares add up to the value. With no stock (qty <= 0) there is no share to split by.
 */
export function splitValueByWarehouse(value: Decimal, qty: Decimal, byWarehouse: ReadonlyMap<string, Decimal>): WarehouseValueSplit {
  const held = [...byWarehouse.entries()].filter(([, q]) => !q.isZero());
  if (qty.lte(0)) return { values: new Map(held.map(([id]) => [id, null])), unassigned: value };
  const values = new Map<string, Decimal | null>(held.map(([id, q]) => [id, value.times(q).div(qty).toDecimalPlaces(VALUE_DP)]));
  let left = value.minus(held.reduce((s, [id]) => s.plus(values.get(id)!), new Decimal(0)));
  const placed = held.reduce((s, [, q]) => s.plus(q), new Decimal(0));
  if (placed.eq(qty) && !left.isZero() && held.length > 0) {
    const largest = [...held].sort(([a, qa], [b, qb]) => qb.comparedTo(qa) || (a < b ? -1 : 1))[0]![0];
    values.set(largest, values.get(largest)!.plus(left));
    left = new Decimal(0);
  }
  return { values, unassigned: left };
}

export interface WarehouseAsOf {
  warehouseId: string;
  qty: Decimal;
  /** Share of the item's value; null before the baseline or when the item holds no stock. */
  value: Decimal | null;
}

export interface ItemAsOf {
  itemId: string;
  isActive: boolean;
  /** Item total as of the day (every warehouse, legacy rows without one too). */
  qty: Decimal;
  /** Σ value_delta as of the day; null on a day before the item's baseline. */
  value: Decimal | null;
  /** VALUATION_BEFORE_BASELINE when value is null for that reason. */
  valueStatus: 'ok' | typeof VALUATION_BEFORE_BASELINE;
  /** The first day a value is known (the baseline day) when valueStatus is VALUATION_BEFORE_BASELINE. */
  valueAvailableFrom: string | null;
  /** Warehouses (of the query) that hold a quantity as of the day. */
  warehouses: WarehouseAsOf[];
  /** Value no warehouse holds (splitValueByWarehouse); null when value is. */
  unassignedValue: Decimal | null;
}

export interface StockAsOfQuery {
  /** Business day (YYYY-MM-DD), inclusive. */
  day: string;
  /** Warehouses listed in `warehouses`; omitted, every warehouse (inactive ones per includeInactive). */
  warehouseIds?: readonly string[];
  itemIds?: readonly string[];
  /** Also inactive items, and inactive warehouses when warehouseIds is omitted, that hold a balance on the day. */
  includeInactive: boolean;
}

/**
 * Item total quantity and value as of the end of `day`, walked back from the live item row, for
 * the items that hold either now or have rows after the day, and the `alsoIds` items.
 */
async function itemTotalsAsOf(db: Db, day: string, itemIds?: readonly string[], alsoIds: readonly string[] = []) {
  const itemId = itemIds ? { in: [...itemIds] } : undefined;
  const later = await db.stockMovement.groupBy({
    by: ['itemId', 'movementType'],
    where: { itemId, isCancelled: false, date: { gte: businessDayRange(day).lt } },
    _sum: { quantity: true, valueDelta: true },
  });
  const laterIds = [...new Set(later.map((r) => r.itemId))];
  const items = await db.inventoryItem.findMany({
    where: {
      id: itemId,
      OR: [{ currentStock: { not: 0 } }, { stockValue: { not: 0 } }, { id: { in: [...new Set([...laterIds, ...alsoIds])] } }],
    },
    select: { id: true, isActive: true, currentStock: true, stockValue: true },
  });
  const totals = new Map(items.map((i) => [i.id, {
    isActive: i.isActive, qty: new Decimal(i.currentStock.toString()), value: new Decimal(i.stockValue.toString()),
  }]));
  for (const row of later) {
    const t = totals.get(row.itemId);
    if (!t) continue;
    t.qty = t.qty.minus(signedQuantity(row.movementType, row._sum.quantity?.toString() ?? 0));
    t.value = t.value.minus(row._sum.valueDelta?.toString() ?? 0);
  }
  return totals;
}

/**
 * Quantity and value per item, and per warehouse, as of the end of `day` (plan §2.5). Items with
 * neither a quantity nor a value on the day are left out.
 */
export async function stockAsOf(db: Db, q: StockAsOfQuery): Promise<ItemAsOf[]> {
  if (q.itemIds?.length === 0) return [];
  const allWarehouses = await db.warehouse.findMany({ select: { id: true, isActive: true } });
  const listed = new Set(q.warehouseIds ?? allWarehouses.filter((w) => q.includeInactive || w.isActive).map((w) => w.id));
  // Every warehouse, not only the listed ones: a share is of the item's whole stock.
  const byPair = await qtyAsOfByWarehouse(db, { warehouseIds: allWarehouses.map((w) => w.id), itemIds: q.itemIds, day: q.day });
  const pairsByItem = new Map<string, Map<string, Decimal>>();
  for (const [key, qty] of byPair) {
    const [itemId, warehouseId] = key.split('::') as [string, string];
    pairsByItem.set(itemId, (pairsByItem.get(itemId) ?? new Map()).set(warehouseId, qty));
  }
  // A warehouse may hold stock of an item whose total is 0 (item vs warehouse drift): listed too.
  const heldIds = [...pairsByItem.entries()].filter(([, m]) => [...m.values()].some((v) => !v.isZero())).map(([id]) => id);
  const [totals, baselines] = await Promise.all([
    itemTotalsAsOf(db, q.day, q.itemIds, heldIds),
    valuationBaselineDays(db, q.itemIds),
  ]);

  const result: ItemAsOf[] = [];
  for (const [itemId, t] of totals) {
    if (!q.includeInactive && !t.isActive) continue;
    const known = valueKnownOn(baselines.get(itemId), q.day);
    const pairs = pairsByItem.get(itemId) ?? new Map<string, Decimal>();
    const split = known ? splitValueByWarehouse(t.value, t.qty, pairs) : null;
    const warehouses = [...pairs.entries()]
      .filter(([id, qty]) => listed.has(id) && !qty.isZero())
      .map(([warehouseId, qty]) => ({ warehouseId, qty, value: split?.values.get(warehouseId) ?? null }));
    if (t.qty.isZero() && (!known || t.value.isZero()) && warehouses.length === 0) continue;
    result.push({
      itemId, isActive: t.isActive, qty: t.qty,
      value: known ? t.value : null,
      valueStatus: known ? 'ok' : VALUATION_BEFORE_BASELINE,
      valueAvailableFrom: known ? null : baselines.get(itemId)!,
      warehouses,
      unassignedValue: split ? split.unassigned : null,
    });
  }
  return result;
}

/** Unit value of a quantity and its value (6 dp), or null without stock or value. */
export function unitValueOf(qty: Decimal, value: Decimal | null): Decimal | null {
  return value !== null && qty.gt(0) ? value.div(qty).toDecimalPlaces(UNIT_COST_DP) : null;
}

// ── Valued stock card (PR-6.13c) ─────────────────────────────────────────────

/** Rows a stock card answers at most; a longer range is refused (STOCK_CARD_TOO_MANY_ROWS). */
export const MAX_STOCK_CARD_ROWS = 2000;
export const STOCK_CARD_TOO_MANY_ROWS = 'STOCK_CARD_TOO_MANY_ROWS';

export interface StockCardRow {
  id: string;
  date: Date;
  movementNumber: string;
  movementType: StockMovementType;
  warehouseId: string | null;
  referenceType: string | null;
  referenceId: string | null;
  referenceNumber: string | null;
  notes: string | null;
  /** Signed quantity the row moved (0 for Revaluation). */
  qty: Decimal;
  /** Signed value the row moved on the item's book (0 for a transfer leg). */
  valueDelta: Decimal;
  unitCost: Decimal;
  /** Quantity after the row (of the warehouse when the card is per warehouse). */
  balanceQty: Decimal;
  /** Item value after the row; null on a warehouse card or before the item's baseline. */
  balanceValue: Decimal | null;
}

export interface StockCard {
  itemId: string;
  warehouseId: string | null;
  from: string;
  to: string;
  opening: { qty: Decimal; value: Decimal | null };
  closing: { qty: Decimal; value: Decimal | null };
  /** The item's baseline day when part of the range is before it (no value there), else null. */
  valueAvailableFrom: string | null;
  rows: StockCardRow[];
}

/** Processing order of a card: date, then entry time, then number and id (the walk's order). */
const CARD_ORDER = [{ date: 'asc' }, { createdAt: 'asc' }, { movementNumber: 'asc' }, { id: 'asc' }] as const;

/**
 * The movements of one item from the start of `from` to the end of `to` (business days), with the
 * quantity and value after each. The closing balance is the as-of figure of `to`, the opening one
 * that less the rows of the range, so the card agrees with the snapshot on both ends. Per warehouse
 * (warehouseId) the card moves that warehouse's quantity and shows each row's value, but no value
 * balance: value is per item, a transfer moves none. Cancelled rows moved nothing and stay out.
 */
export async function valuedStockCard(db: Db, itemId: string, q: { from: string; to: string; warehouseId?: string | null }): Promise<StockCard> {
  const warehouseId = q.warehouseId ?? null;
  const where = {
    itemId, isCancelled: false, warehouseId: warehouseId ?? undefined,
    date: { gte: businessDayRange(q.from).gte, lt: businessDayRange(q.to).lt },
  };
  const count = await db.stockMovement.count({ where });
  if (count > MAX_STOCK_CARD_ROWS) {
    throw new BusinessError(
      `Kartu stok periode ini berisi ${count} gerakan, lebih dari batas ${MAX_STOCK_CARD_ROWS}. Persempit rentang tanggalnya.`,
      STOCK_CARD_TOO_MANY_ROWS,
    );
  }
  const [rows, closing, baselines] = await Promise.all([
    db.stockMovement.findMany({
      where, orderBy: [...CARD_ORDER],
      select: {
        id: true, date: true, movementNumber: true, movementType: true, warehouseId: true, referenceType: true,
        referenceId: true, referenceNumber: true, notes: true, quantity: true, valueDelta: true, unitCost: true,
      },
    }),
    closingOf(db, itemId, q.to, warehouseId),
    valuationBaselineDays(db, [itemId]),
  ]);
  const baselineDay = baselines.get(itemId);
  const moved = rows.map((r) => ({ ...r, qty: signedQuantity(r.movementType, r.quantity.toString()), valueDelta: new Decimal(r.valueDelta.toString()) }));
  const openingQty = moved.reduce((s, r) => s.minus(r.qty), closing.qty);
  const openingValue = moved.reduce((s, r) => s.minus(r.valueDelta), closing.value);
  const valued = warehouseId === null;
  let qty = openingQty;
  let value = openingValue;
  const cardRows = moved.map((r): StockCardRow => {
    qty = qty.plus(r.qty);
    value = value.plus(r.valueDelta);
    const known = valued && valueKnownOn(baselineDay, businessDayOf(r.date));
    return {
      id: r.id, date: r.date, movementNumber: r.movementNumber, movementType: r.movementType, warehouseId: r.warehouseId,
      referenceType: r.referenceType, referenceId: r.referenceId, referenceNumber: r.referenceNumber, notes: r.notes,
      qty: r.qty, valueDelta: r.valueDelta, unitCost: new Decimal(r.unitCost.toString()),
      balanceQty: qty, balanceValue: known ? value : null,
    };
  });
  const openingKnown = valued && valueKnownOn(baselineDay, addDays(q.from, -1));
  const closingKnown = valued && valueKnownOn(baselineDay, q.to);
  return {
    itemId, warehouseId, from: q.from, to: q.to,
    opening: { qty: openingQty, value: openingKnown ? openingValue : null },
    closing: { qty: closing.qty, value: closingKnown ? closing.value : null },
    valueAvailableFrom: valued && !openingKnown && baselineDay !== undefined ? baselineDay : null,
    rows: cardRows,
  };
}

/** Quantity (of the item, or of one warehouse) and item value as of the end of `day`. */
async function closingOf(db: Db, itemId: string, day: string, warehouseId: string | null): Promise<{ qty: Decimal; value: Decimal }> {
  const totals = await itemTotalsAsOf(db, day, [itemId]);
  const t = totals.get(itemId) ?? { qty: new Decimal(0), value: new Decimal(0) };
  if (warehouseId === null) return { qty: t.qty, value: t.value };
  const byWarehouse = await qtyAsOf(db, { warehouseId, itemIds: [itemId], day });
  return { qty: byWarehouse.get(itemId)!, value: t.value };
}
