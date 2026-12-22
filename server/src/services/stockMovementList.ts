/**
 * Query building for the stock movement history, GET /api/inventory/movements
 * and GET /api/inventory/movements/summary. Both share `buildStockMovementWhere`
 * so the KPI cards describe exactly the rows the list shows.
 *
 * Filters: itemId, warehouseId, movementType (StockMovementType),
 * status (active | cancelled), startDate/endDate (YYYY-MM-DD, business-day
 * range), search (movement no., reference no., notes, item code/name).
 */
import { Prisma, StockMovementType } from '@prisma/client';
import { firstString, localDayRange, parseDateParam, type SortSpec } from '../utils/listQuery';

export const STOCK_MOVEMENT_SORT_FIELDS = ['date', 'movementNumber', 'item', 'quantity', 'totalValue'] as const;
export type StockMovementSortField = (typeof STOCK_MOVEMENT_SORT_FIELDS)[number];
/** Historic order of the endpoint (kept when no `sort` is sent). */
export const LEGACY_STOCK_MOVEMENT_ORDER: Prisma.StockMovementOrderByWithRelationInput[] = [{ movementNumber: 'desc' }];
export const DEFAULT_STOCK_MOVEMENT_SORT: SortSpec<StockMovementSortField> = { field: 'date', dir: 'desc' };

const MOVEMENT_TYPES = new Set<string>(Object.values(StockMovementType));
export const STOCK_MOVEMENT_STATUS_FILTERS = ['active', 'cancelled'] as const;

/** Inbound movement types (stock increases). */
export const INBOUND_TYPES: readonly StockMovementType[] = ['In', 'AdjustmentIn', 'TransferIn'];
/** Value-only movement (quantity 0): neither inbound nor outbound. */
export const VALUE_ONLY_TYPES: readonly StockMovementType[] = ['Revaluation'];
/** Moves between warehouses: no stock or value enters or leaves the company (E3-R14). */
export const TRANSFER_TYPES: readonly StockMovementType[] = ['TransferIn', 'TransferOut'];

export type StockMovementWhereResult =
  | { ok: true; where: Prisma.StockMovementWhereInput }
  | { ok: false; error: string };

export function buildStockMovementWhere(query: Record<string, unknown>): StockMovementWhereResult {
  const where: Prisma.StockMovementWhereInput = {};

  const itemId = firstString(query.itemId);
  if (itemId) where.itemId = itemId;
  const warehouseId = firstString(query.warehouseId);
  if (warehouseId) where.warehouseId = warehouseId;

  const movementType = firstString(query.movementType);
  if (movementType) {
    if (!MOVEMENT_TYPES.has(movementType)) return { ok: false, error: 'Tipe gerakan stok tidak dikenal.' };
    where.movementType = movementType as StockMovementType;
  }

  const status = firstString(query.status);
  if (status) {
    if (!(STOCK_MOVEMENT_STATUS_FILTERS as readonly string[]).includes(status)) {
      return { ok: false, error: 'Status gerakan stok tidak dikenal.' };
    }
    where.isCancelled = status === 'cancelled';
  }

  const startDate = parseDateParam(query.startDate);
  const endDate = parseDateParam(query.endDate);
  if (startDate === null || endDate === null) return { ok: false, error: 'Format tanggal harus YYYY-MM-DD.' };
  if (startDate || endDate) where.date = { ...localDayRange(startDate, endDate) };

  const search = firstString(query.search);
  if (search) {
    where.OR = [
      { movementNumber: { contains: search, mode: 'insensitive' } },
      { referenceNumber: { contains: search, mode: 'insensitive' } },
      { notes: { contains: search, mode: 'insensitive' } },
      { item: { name: { contains: search, mode: 'insensitive' } } },
      { item: { code: { contains: search, mode: 'insensitive' } } },
    ];
  }

  return { ok: true, where };
}

export function stockMovementOrderBy(
  sort: SortSpec<StockMovementSortField>,
): Prisma.StockMovementOrderByWithRelationInput[] {
  const { field, dir } = sort;
  const primary: Prisma.StockMovementOrderByWithRelationInput =
    field === 'item' ? { item: { name: dir } } : { [field]: dir };
  // Stable tie-breaker (movement numbers are unique).
  return field === 'movementNumber' ? [primary] : [primary, { movementNumber: dir }];
}

export interface StockMovementTypeGroup {
  movementType: StockMovementType;
  isCancelled: boolean;
  _count: { _all: number };
  _sum: { quantity: Prisma.Decimal | null; totalValue: Prisma.Decimal | null; valueDelta: Prisma.Decimal | null };
}

export interface StockMovementSummary {
  /** Every movement matching the filters, cancelled ones included. */
  count: number;
  cancelledCount: number;
  /** Non-cancelled inbound (In, AdjustmentIn); transfers are not in it (E3-R14). */
  inCount: number;
  inQty: number;
  inValue: number;
  /** Non-cancelled outbound (Out, AdjustmentOut); transfers are not in it (E3-R14). */
  outCount: number;
  outQty: number;
  outValue: number;
  /** Non-cancelled TransferIn / TransferOut rows, outside the in/out totals. */
  transferInCount: number;
  transferInQty: number;
  transferInValue: number;
  transferOutCount: number;
  transferOutQty: number;
  transferOutValue: number;
  /** Non-cancelled Revaluation rows: value only, no quantity; the signed net of their value_delta. */
  revaluationCount: number;
  revaluationValue: number;
}

const dec = (v: Prisma.Decimal | number | null | undefined) => new Prisma.Decimal(v ?? 0);

interface Bucket { count: number; qty: Prisma.Decimal; value: Prisma.Decimal }

const emptyBucket = (): Bucket => ({ count: 0, qty: dec(0), value: dec(0) });
const addTo = (b: Bucket, g: StockMovementTypeGroup): Bucket => ({
  count: b.count + g._count._all,
  qty: b.qty.plus(dec(g._sum.quantity)),
  value: b.value.plus(dec(g._sum.totalValue)),
});

/** Bucket of a non-cancelled, non-Revaluation group. */
function bucketOf(type: StockMovementType): 'in' | 'out' | 'transferIn' | 'transferOut' {
  if (TRANSFER_TYPES.includes(type)) return type === 'TransferIn' ? 'transferIn' : 'transferOut';
  return INBOUND_TYPES.includes(type) ? 'in' : 'out';
}

export function summarizeStockMovements(groups: readonly StockMovementTypeGroup[]): StockMovementSummary {
  let count = 0;
  let cancelledCount = 0;
  let revaluationCount = 0;
  let revaluationValue = dec(0);
  const buckets = { in: emptyBucket(), out: emptyBucket(), transferIn: emptyBucket(), transferOut: emptyBucket() };

  for (const g of groups) {
    const c = g._count._all;
    count += c;
    if (g.isCancelled) {
      cancelledCount += c;
    } else if (VALUE_ONLY_TYPES.includes(g.movementType)) {
      revaluationCount += c;
      revaluationValue = revaluationValue.plus(dec(g._sum.valueDelta));
    } else {
      const key = bucketOf(g.movementType);
      buckets[key] = addTo(buckets[key], g);
    }
  }

  const qty = (b: Bucket) => b.qty.toDecimalPlaces(3).toNumber();
  const value = (b: Bucket) => b.value.toDecimalPlaces(2).toNumber();
  const { in: inB, out: outB, transferIn, transferOut } = buckets;
  return {
    count,
    cancelledCount,
    inCount: inB.count,
    inQty: qty(inB),
    inValue: value(inB),
    outCount: outB.count,
    outQty: qty(outB),
    outValue: value(outB),
    transferInCount: transferIn.count,
    transferInQty: qty(transferIn),
    transferInValue: value(transferIn),
    transferOutCount: transferOut.count,
    transferOutQty: qty(transferOut),
    transferOutValue: value(transferOut),
    revaluationCount,
    revaluationValue: revaluationValue.toDecimalPlaces(2).toNumber(),
  };
}
