// Per-warehouse stock as of the end of a date, from the one as-of rule in
// services/inventory/stockAsOf.ts: quantity walked back from inventory_stocks, value from the value
// ledger (Σ value_delta as of the business day, WIB), shared over the warehouses by quantity. A day
// before an item's valuation baseline shows its quantity without a value (VALUATION_BEFORE_BASELINE).

import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { stockAsOf, unitValueOf, VALUATION_BEFORE_BASELINE } from './inventory/stockAsOf';
import { businessDayOf } from '../utils/businessDate';

export interface SnapshotItem {
  itemId: string;
  code: string;
  name: string;
  unit: string;
  category: string | null;  // klasifikasi: Bahan Baku / Produk Jadi / dll
  qty: number;          // stock as-of end-of-date (exact)
  /** The item's unit value as of the date (its book value / its stock); null when value is. */
  averageCost: number | null;
  /** This warehouse's share of the item's book value as of the date; null before the baseline or without stock. */
  value: number | null;
  /** VALUATION_BEFORE_BASELINE when the date is before the item's valuation baseline. */
  valueStatus?: typeof VALUATION_BEFORE_BASELINE;
  /** The first date a value is known for the item, with valueStatus. */
  valueAvailableFrom?: string;
}

export interface SnapshotWarehouse {
  warehouseId: string;
  code: string;
  name: string;
  location: string | null;
  isDefault: boolean;
  isActive: boolean;
  items: SnapshotItem[];   // only non-zero qty, sorted desc by qty
  /** Σ of the valued lines. */
  totalValue: number;
  itemCount: number;
}

export interface StockSnapshot {
  asOfDate: string;        // YYYY-MM-DD
  warehouses: SnapshotWarehouse[];
  /** Σ warehouse totals, plus the value no warehouse holds when the snapshot covers every warehouse. */
  grandTotalValue: number;
  /** Book value held by no warehouse (an item at stock <= 0, or an item vs warehouse drift); 0 with a warehouse filter. */
  unassignedValue: number;
  valuationNote: string;
}

const NOTE =
  'Kuantitas dan nilai dihitung dari riwayat pergerakan stok dan buku nilai persediaan per akhir tanggal. ' +
  'Nilai barang per gudang mengikuti porsi kuantitasnya.';
const NOTE_BEFORE_BASELINE =
  'Kuantitas dan nilai dihitung dari riwayat pergerakan stok dan buku nilai persediaan per akhir tanggal. ' +
  'Nilai barang per gudang mengikuti porsi kuantitasnya. ' +
  'Barang tanpa nilai: tanggalnya sebelum nilai awal buku nilai, kuantitasnya tetap tepat.';

const money = (d: Decimal) => d.toDecimalPlaces(2).toNumber();

/**
 * Build a per-warehouse stock snapshot as of the end of `dateStr` (YYYY-MM-DD).
 * @param dateStr - target date (inclusive, end-of-day)
 * @param warehouseIds - optional filter; when omitted, the active warehouses and any inactive one
 *   that holds stock on the date
 */
export async function buildStockSnapshot(
  dateStr: string,
  warehouseIds?: string[],
): Promise<StockSnapshot> {
  // A full timestamp is read as the business day it falls on.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : businessDayOf(new Date(dateStr));
  const filtered = !!warehouseIds && warehouseIds.length > 0;

  // One snapshot of the tables: the live rows and the rows after the day must agree.
  return prisma.$transaction(async (tx) => {
    const warehouses = await tx.warehouse.findMany({
      where: filtered ? { id: { in: warehouseIds } } : undefined,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    if (warehouses.length === 0) {
      return { asOfDate: dateStr, warehouses: [], grandTotalValue: 0, unassignedValue: 0, valuationNote: NOTE };
    }

    const asOf = await stockAsOf(tx, { day, warehouseIds: warehouses.map((w) => w.id), includeInactive: true });
    const items = asOf.length === 0 ? [] : await tx.inventoryItem.findMany({
      where: { id: { in: asOf.map((a) => a.itemId) } },
      select: { id: true, code: true, name: true, unit: true, category: true },
    });
    const meta = new Map(items.map((it) => [it.id, it]));

    const lines = new Map<string, SnapshotItem[]>(warehouses.map((w) => [w.id, []]));
    for (const a of asOf) {
      const m = meta.get(a.itemId)!;
      const unitValue = unitValueOf(a.qty, a.value);
      for (const wh of a.warehouses) {
        lines.get(wh.warehouseId)?.push({
          itemId: a.itemId,
          code: m.code,
          name: m.name,
          unit: m.unit,
          category: m.category ?? null,
          qty: wh.qty.toDecimalPlaces(3).toNumber(),
          averageCost: unitValue?.toNumber() ?? null,
          value: wh.value === null ? null : money(wh.value),
          ...(a.valueAvailableFrom ? { valueStatus: VALUATION_BEFORE_BASELINE, valueAvailableFrom: a.valueAvailableFrom } : {}),
        });
      }
    }

    const result: SnapshotWarehouse[] = warehouses
      .filter((w) => filtered || w.isActive || lines.get(w.id)!.length > 0)
      .map((w) => {
        const whItems = lines.get(w.id)!.sort((a, b) => b.qty - a.qty);
        const total = whItems.reduce((s, it) => (it.value === null ? s : s.plus(it.value)), new Decimal(0));
        return {
          warehouseId: w.id,
          code: w.code,
          name: w.name,
          location: w.location,
          isDefault: w.isDefault,
          isActive: w.isActive,
          items: whItems,
          totalValue: money(total),
          itemCount: whItems.length,
        };
      });
    const unassigned = filtered
      ? new Decimal(0)
      : asOf.reduce((s, a) => (a.unassignedValue === null ? s : s.plus(a.unassignedValue)), new Decimal(0));
    const grand = result.reduce((s, w) => s.plus(w.totalValue), unassigned);

    return {
      asOfDate: dateStr,
      warehouses: result,
      grandTotalValue: money(grand),
      unassignedValue: money(unassigned),
      valuationNote: asOf.some((a) => a.valueAvailableFrom) ? NOTE_BEFORE_BASELINE : NOTE,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
