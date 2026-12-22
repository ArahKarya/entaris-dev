/**
 * Query building + row enrichment for the stock opname list (GET /api/stock-opname).
 * The header stores its warehouse (stock_opnames.warehouse_id); sessions created before that
 * column existed fall back to the warehouse of their adjustment movements (or lines).
 */
import { Prisma, StockOpnameStatus } from '@prisma/client';
import { firstString, localDayRange, parseDateParam, type SortSpec } from '../utils/listQuery';

export const STOCK_OPNAME_SORT_FIELDS = ['date', 'opnameNumber'] as const;
export type StockOpnameSortField = (typeof STOCK_OPNAME_SORT_FIELDS)[number];
export const DEFAULT_STOCK_OPNAME_SORT: SortSpec<StockOpnameSortField> = { field: 'date', dir: 'desc' };

/** Movement referenceType written by POST /stock-opname. */
export const OPNAME_REFERENCE_TYPE = 'StockOpname';

/** Description prefix of a revaluation line in a count's journal (written before PR-6.8a removed count revaluation). */
export const OPNAME_REVALUATION_LINE = 'Revaluasi nilai ';

const STATUSES = new Set<string>(Object.values(StockOpnameStatus));

export type StockOpnameWhereResult =
  | { ok: true; where: Prisma.StockOpnameWhereInput }
  | { ok: false; error: string };

export interface StockOpnameWhereOptions {
  /**
   * Opname ids whose adjustment movements hit `query.warehouseId`; required
   * when that filter is set (resolved by the caller with one query).
   */
  warehouseOpnameIds?: readonly string[];
}

export function buildStockOpnameWhere(
  query: Record<string, unknown>,
  options: StockOpnameWhereOptions = {},
): StockOpnameWhereResult {
  const where: Prisma.StockOpnameWhereInput = {};
  const and: Prisma.StockOpnameWhereInput[] = [];

  const status = firstString(query.status);
  if (status) {
    if (!STATUSES.has(status)) return { ok: false, error: 'Status stok opname tidak dikenal.' };
    where.status = status as StockOpnameStatus;
  }

  const startDate = parseDateParam(query.startDate);
  const endDate = parseDateParam(query.endDate);
  if (startDate === null || endDate === null) {
    return { ok: false, error: 'Format tanggal harus YYYY-MM-DD.' };
  }
  if (startDate || endDate) {
    where.date = { ...localDayRange(startDate, endDate) };
  }

  const warehouseId = firstString(query.warehouseId);
  if (warehouseId) {
    and.push({
      OR: [
        { warehouseId },
        { id: { in: [...(options.warehouseOpnameIds ?? [])] } },
        { items: { some: { warehouseId } } },
      ],
    });
  }

  const search = firstString(query.search);
  if (search) {
    and.push({
      OR: [
        { opnameNumber: { contains: search, mode: 'insensitive' } },
        { notes: { contains: search, mode: 'insensitive' } },
        { createdBy: { fullName: { contains: search, mode: 'insensitive' } } },
      ],
    });
  }

  if (and.length === 1) Object.assign(where, and[0]);
  else if (and.length > 1) where.AND = and;

  return { ok: true, where };
}

export function stockOpnameOrderBy(
  sort: SortSpec<StockOpnameSortField>,
): Prisma.StockOpnameOrderByWithRelationInput[] {
  const { field, dir } = sort;
  const primary: Prisma.StockOpnameOrderByWithRelationInput = { [field]: dir };
  // Stable tie-breaker so rows never jump between pages.
  return field === 'opnameNumber' ? [primary] : [primary, { opnameNumber: dir }];
}

type DecimalLike = Prisma.Decimal | number | string;

export interface OpnameLineValue {
  stockOpnameId: string;
  difference: DecimalLike;
  totalValue: DecimalLike;
}

/**
 * Value summary of one count (E3-R14). A line's totalValue is the value its movement posted (the
 * route stores |value_delta| there; lines before the value ledger keep |difference| x average).
 * Surplus and deficit are never netted inside each other; the revaluation (signed) is the count's own
 * Revaluation rows, or for a count made before the value ledger its journal's revaluation lines
 * (services/inventory/opnameSummary.ts; count revaluation was removed in PR-6.8a).
 */
export interface OpnameVariance {
  /** Σ |totalValue| over all lines: gross, surplus and deficit added together (legacy list field). */
  totalVariance: number;
  /** Lines whose difference is not zero. */
  itemsWithDiff: number;
  /** Σ totalValue of the lines whose difference is positive. */
  surplusValue: number;
  /** Σ totalValue of the lines whose difference is negative (a positive amount). */
  deficitValue: number;
  /** The count's revaluation (signed): its own Revaluation rows, else its journal's legacy revaluation lines. */
  revaluationValue: number;
  /** surplus − deficit + revaluation: what the count moved into the inventory value. */
  netValue: number;
}

const D0 = new Prisma.Decimal(0);
const cents = (v: Prisma.Decimal) => v.toDecimalPlaces(2);

interface VarianceAcc { gross: Prisma.Decimal; surplus: Prisma.Decimal; deficit: Prisma.Decimal; itemsWithDiff: number }

/**
 * Per-opname variance from the lines of a whole page (one query instead of N), in Decimal.
 * `revaluations` maps an opname id to its signed revaluation (opnameRevaluations).
 */
export function summarizeOpnameLines(
  lines: readonly OpnameLineValue[],
  revaluations: ReadonlyMap<string, DecimalLike> = new Map(),
): Map<string, OpnameVariance> {
  const acc = new Map<string, VarianceAcc>();
  for (const line of lines) {
    const a = acc.get(line.stockOpnameId) ?? { gross: D0, surplus: D0, deficit: D0, itemsWithDiff: 0 };
    const value = new Prisma.Decimal(line.totalValue).abs();
    const difference = new Prisma.Decimal(line.difference);
    const next = { ...a, gross: a.gross.plus(value) };
    if (difference.gt(0)) next.surplus = a.surplus.plus(value);
    if (difference.lt(0)) next.deficit = a.deficit.plus(value);
    if (!difference.isZero()) next.itemsWithDiff = a.itemsWithDiff + 1;
    acc.set(line.stockOpnameId, next);
  }
  for (const id of revaluations.keys()) {
    if (!acc.has(id)) acc.set(id, { gross: D0, surplus: D0, deficit: D0, itemsWithDiff: 0 });
  }
  const out = new Map<string, OpnameVariance>();
  for (const [id, a] of acc) {
    // Each part rounded first, so the net is exactly surplus − deficit + revaluation as shown.
    const [surplus, deficit, revaluation] = [a.surplus, a.deficit, new Prisma.Decimal(revaluations.get(id) ?? 0)].map(cents);
    out.set(id, {
      totalVariance: cents(a.gross).toNumber(),
      itemsWithDiff: a.itemsWithDiff,
      surplusValue: surplus.toNumber(),
      deficitValue: deficit.toNumber(),
      revaluationValue: revaluation.toNumber(),
      netValue: surplus.minus(deficit).plus(revaluation).toNumber(),
    });
  }
  return out;
}

/** The variance of an opname with no line and no revaluation. */
export const EMPTY_OPNAME_VARIANCE: OpnameVariance = {
  totalVariance: 0, itemsWithDiff: 0, surplusValue: 0, deficitValue: 0, revaluationValue: 0, netValue: 0,
};

export interface WarehouseRef {
  id: string;
  code: string;
  name: string;
}

export interface OpnameMovementWarehouse {
  referenceId: string | null;
  warehouse: WarehouseRef | null;
}

/** Opname id → distinct warehouses its adjustment movements touched. */
export function opnameWarehouses(rows: readonly OpnameMovementWarehouse[]): Map<string, WarehouseRef[]> {
  const out = new Map<string, WarehouseRef[]>();
  for (const row of rows) {
    if (!row.referenceId || !row.warehouse) continue;
    const list = out.get(row.referenceId) ?? [];
    if (!list.some((w) => w.id === row.warehouse!.id)) list.push(row.warehouse);
    out.set(row.referenceId, list);
  }
  return out;
}

/** Header warehouse first, then any other warehouse the movements touched (deduplicated). */
export function mergeOpnameWarehouses(
  header: WarehouseRef | null | undefined,
  fromMovements: readonly WarehouseRef[],
): WarehouseRef[] {
  const out: WarehouseRef[] = header ? [header] : [];
  for (const w of fromMovements) {
    if (!out.some((x) => x.id === w.id)) out.push(w);
  }
  return out;
}
