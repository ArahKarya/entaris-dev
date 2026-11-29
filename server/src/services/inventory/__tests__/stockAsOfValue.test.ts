/**
 * Unit test of the as-of value (services/inventory/stockAsOf.ts, PR-6.13c) on an in-memory
 * stand-in for its queries: the business-day boundary under APP_UTC_OFFSET, the value of a
 * transfer per warehouse, Revaluation rows, the valuation baseline, and the quantity parity with
 * the PR-6.8a walk (qtyAsOfByWarehouse).
 */
import { describe, it, expect, afterEach } from 'vitest';
import Decimal from 'decimal.js';
import type { Prisma, StockMovementType } from '@prisma/client';
import {
  qtyAsOfByWarehouse, splitValueByWarehouse, stockAsOf, unitValueOf, valueKnownOn, VALUATION_BEFORE_BASELINE,
} from '../stockAsOf';
import { stockKey } from '../stockLocks';

interface Row {
  itemId: string; warehouseId: string | null; movementType: StockMovementType; quantity: number; valueDelta: number;
  date: Date; isCancelled?: boolean; referenceType?: string;
}
interface Item { id: string; isActive?: boolean; currentStock: number; stockValue: number }

const inList = (filter: { in: string[] } | undefined, v: string | null) => !filter || (v !== null && filter.in.includes(v));
const dec = (n: number) => new Decimal(n);

/** Just enough of the client for stockAsOf: warehouses, live rows, items and the grouped movements. */
function fakeDb(o: { warehouses: { id: string; isActive?: boolean }[]; items: Item[]; live: { itemId: string; warehouseId: string; currentStock: number }[]; movements: Row[] }) {
  const matches = (m: Row, where: any) =>
    inList(where.warehouseId, m.warehouseId) && inList(where.itemId, m.itemId)
    && (m.isCancelled ?? false) === where.isCancelled
    && (!where.date || m.date >= where.date.gte)
    && (!where.movementType || m.movementType === where.movementType)
    && (!where.referenceType || m.referenceType === where.referenceType);
  return {
    warehouse: { findMany: async () => o.warehouses.map((w) => ({ id: w.id, isActive: w.isActive ?? true })) },
    inventoryStock: {
      findMany: async ({ where }: any) => o.live
        .filter((r) => inList(where.warehouseId, r.warehouseId) && inList(where.itemId, r.itemId))
        .map((r) => ({ ...r, currentStock: dec(r.currentStock) })),
    },
    inventoryItem: {
      findMany: async ({ where }: any) => o.items
        .filter((i) => inList(where.id, i.id))
        .filter((i) => i.currentStock !== 0 || i.stockValue !== 0 || where.OR[2].id.in.includes(i.id))
        .map((i) => ({ id: i.id, isActive: i.isActive ?? true, currentStock: dec(i.currentStock), stockValue: dec(i.stockValue) })),
    },
    stockMovement: {
      groupBy: async ({ by, where }: any) => {
        const groups = new Map<string, any>();
        for (const m of o.movements.filter((r) => matches(r, where))) {
          const key = by.map((k: string) => (m as any)[k]).join('|');
          const g = groups.get(key) ?? {
            ...Object.fromEntries(by.map((k: string) => [k, (m as any)[k]])),
            _sum: { quantity: dec(0), valueDelta: dec(0) }, _max: { date: null as Date | null },
          };
          g._sum = { quantity: g._sum.quantity.plus(m.quantity), valueDelta: g._sum.valueDelta.plus(m.valueDelta) };
          g._max = { date: !g._max.date || m.date > g._max.date ? m.date : g._max.date };
          groups.set(key, g);
        }
        return [...groups.values()];
      },
    },
  } as unknown as Prisma.TransactionClient;
}

const at = (iso: string) => new Date(iso);

describe('splitValueByWarehouse', () => {
  it('shares the value by quantity; rounding cents go to the warehouse holding the most', () => {
    const { values, unassigned } = splitValueByWarehouse(dec(100), dec(3), new Map([['A', dec(1)], ['B', dec(2)]]));
    expect([values.get('A')!.toFixed(2), values.get('B')!.toFixed(2), unassigned.toFixed(2)]).toEqual(['33.33', '66.67', '0.00']);
  });

  it('with no stock there is no share: the whole value is unassigned', () => {
    const { values, unassigned } = splitValueByWarehouse(dec(12.5), dec(0), new Map([['A', dec(5)], ['B', dec(-5)]]));
    expect([values.get('A'), values.get('B'), unassigned.toNumber()]).toEqual([null, null, 12.5]);
  });

  it('an item vs warehouse drift leaves the value of the unplaced stock unassigned', () => {
    const { values, unassigned } = splitValueByWarehouse(dec(1000), dec(10), new Map([['A', dec(8)]]));
    expect([values.get('A')!.toNumber(), unassigned.toNumber()]).toEqual([800, 200]);
  });
});

describe('valueKnownOn / unitValueOf', () => {
  it('a value is known from the baseline day on, and always without a baseline', () => {
    expect([valueKnownOn(undefined, '2127-01-01'), valueKnownOn('2127-03-01', '2127-02-28'), valueKnownOn('2127-03-01', '2127-03-01')])
      .toEqual([true, false, true]);
  });

  it('unit value only with stock and a value', () => {
    expect([unitValueOf(dec(3), dec(10))!.toFixed(6), unitValueOf(dec(0), dec(10)), unitValueOf(dec(3), null)]).toEqual(['3.333333', null, null]);
  });
});

describe('stockAsOf', () => {
  afterEach(() => { delete process.env.APP_UTC_OFFSET; });

  it('keeps the value of the day although the average rose since (receipt after the day walked back)', async () => {
    const db = fakeDb({
      warehouses: [{ id: 'A' }],
      items: [{ id: 'gkp', currentStock: 200_000, stockValue: 2_400_000_000 }],
      live: [{ itemId: 'gkp', warehouseId: 'A', currentStock: 200_000 }],
      movements: [
        { itemId: 'gkp', warehouseId: 'A', movementType: 'In', quantity: 100_000, valueDelta: 1_000_000_000, date: at('2127-06-10T00:00:00Z') },
        { itemId: 'gkp', warehouseId: 'A', movementType: 'In', quantity: 100_000, valueDelta: 1_400_000_000, date: at('2127-07-01T03:00:00Z') },
      ],
    });
    const [gkp] = await stockAsOf(db, { day: '2127-06-30', includeInactive: true });
    expect([gkp.qty.toNumber(), gkp.value!.toNumber(), gkp.warehouses[0].value!.toNumber()]).toEqual([100_000, 1_000_000_000, 1_000_000_000]);
  });

  it('uses the business offset: under +08:00, 23:30 local stays on the day and 00:30 local of the next day comes off', async () => {
    process.env.APP_UTC_OFFSET = '+08:00';
    const db = fakeDb({
      warehouses: [{ id: 'A' }],
      items: [{ id: 'gkp', currentStock: 83, stockValue: 830 }],
      live: [{ itemId: 'gkp', warehouseId: 'A', currentStock: 83 }],
      movements: [
        // 2127-06-30 23:30 +08:00 = 15:30Z: on the day.
        { itemId: 'gkp', warehouseId: 'A', movementType: 'Out', quantity: 10, valueDelta: -100, date: at('2127-06-30T15:30:00Z') },
        // 2127-07-01 00:30 +08:00 = 2127-06-30 16:30Z: the next day (it would still be 30 Jun in WIB).
        { itemId: 'gkp', warehouseId: 'A', movementType: 'Out', quantity: 7, valueDelta: -70, date: at('2127-06-30T16:30:00Z') },
      ],
    });
    const [gkp] = await stockAsOf(db, { day: '2127-06-30', includeInactive: true });
    expect([gkp.qty.toNumber(), gkp.value!.toNumber()]).toEqual([90, 900]);
  });

  it('a transfer after the day moves the warehouse values back, not the item value', async () => {
    const db = fakeDb({
      warehouses: [{ id: 'A' }, { id: 'B' }],
      items: [{ id: 'gkp', currentStock: 100, stockValue: 1_000 }],
      live: [{ itemId: 'gkp', warehouseId: 'A', currentStock: 60 }, { itemId: 'gkp', warehouseId: 'B', currentStock: 40 }],
      movements: [
        { itemId: 'gkp', warehouseId: 'A', movementType: 'TransferOut', quantity: 40, valueDelta: 0, date: at('2127-07-01T03:00:00Z') },
        { itemId: 'gkp', warehouseId: 'B', movementType: 'TransferIn', quantity: 40, valueDelta: 0, date: at('2127-07-01T03:00:00Z') },
      ],
    });
    const [before] = await stockAsOf(db, { day: '2127-06-30', includeInactive: true });
    const [after] = await stockAsOf(db, { day: '2127-07-01', includeInactive: true });
    const byWh = (a: typeof before) => Object.fromEntries(a.warehouses.map((w) => [w.warehouseId, w.value!.toNumber()]));
    expect([before.value!.toNumber(), byWh(before)]).toEqual([1_000, { A: 1_000 }]);
    expect([after.value!.toNumber(), byWh(after)]).toEqual([1_000, { A: 600, B: 400 }]);
  });

  it('a Revaluation row moves the value as of its day and no quantity', async () => {
    const db = fakeDb({
      warehouses: [{ id: 'A' }],
      items: [{ id: 'gkp', currentStock: 100, stockValue: 1_250 }],
      live: [{ itemId: 'gkp', warehouseId: 'A', currentStock: 100 }],
      movements: [
        { itemId: 'gkp', warehouseId: null, movementType: 'Revaluation', quantity: 0, valueDelta: 250, date: at('2127-07-05T03:00:00Z'), referenceType: 'PurchaseInvoice' },
      ],
    });
    const [before] = await stockAsOf(db, { day: '2127-07-04', includeInactive: true });
    const [on] = await stockAsOf(db, { day: '2127-07-05', includeInactive: true });
    expect([before.qty.toNumber(), before.value!.toNumber(), on.qty.toNumber(), on.value!.toNumber()]).toEqual([100, 1_000, 100, 1_250]);
  });

  it('a day before the item baseline returns the quantity without a value', async () => {
    const db = fakeDb({
      warehouses: [{ id: 'A' }],
      items: [{ id: 'gkp', currentStock: 100, stockValue: 1_100 }],
      live: [{ itemId: 'gkp', warehouseId: 'A', currentStock: 100 }],
      movements: [
        { itemId: 'gkp', warehouseId: null, movementType: 'Revaluation', quantity: 0, valueDelta: 100, date: at('2127-03-01T00:00:00Z'), referenceType: 'ValuationBaseline' },
      ],
    });
    const [before] = await stockAsOf(db, { day: '2127-02-28', includeInactive: true });
    expect([before.qty.toNumber(), before.value, before.valueStatus, before.valueAvailableFrom, before.warehouses[0].value])
      .toEqual([100, null, VALUATION_BEFORE_BASELINE, '2127-03-01', null]);
    const [on] = await stockAsOf(db, { day: '2127-03-01', includeInactive: true });
    expect([on.value!.toNumber(), on.valueStatus]).toEqual([1_100, 'ok']);
  });

  it('includeInactive: an inactive item and an inactive warehouse that hold stock are listed only with it', async () => {
    const db = fakeDb({
      warehouses: [{ id: 'A' }, { id: 'OLD', isActive: false }],
      items: [{ id: 'gkp', currentStock: 10, stockValue: 100 }, { id: 'old', isActive: false, currentStock: 5, stockValue: 50 }],
      live: [{ itemId: 'gkp', warehouseId: 'OLD', currentStock: 10 }, { itemId: 'old', warehouseId: 'A', currentStock: 5 }],
      movements: [],
    });
    const all = await stockAsOf(db, { day: '2127-06-30', includeInactive: true });
    const active = await stockAsOf(db, { day: '2127-06-30', includeInactive: false });
    expect(all.map((a) => [a.itemId, a.warehouses.map((w) => w.warehouseId)])).toEqual([['gkp', ['OLD']], ['old', ['A']]]);
    expect(active.map((a) => [a.itemId, a.warehouses.map((w) => w.warehouseId)])).toEqual([['gkp', []]]);
  });

  it('quantity parity with the PR-6.8a walk: every warehouse figure equals qtyAsOfByWarehouse', async () => {
    const movements: Row[] = [
      { itemId: 'gkp', warehouseId: 'A', movementType: 'In', quantity: 50, valueDelta: 500, date: at('2127-06-02T03:00:00Z') },
      { itemId: 'gkp', warehouseId: 'A', movementType: 'TransferOut', quantity: 20, valueDelta: 0, date: at('2127-06-20T03:00:00Z') },
      { itemId: 'gkp', warehouseId: 'B', movementType: 'TransferIn', quantity: 20, valueDelta: 0, date: at('2127-06-20T03:00:00Z') },
      { itemId: 'gkp', warehouseId: 'B', movementType: 'Out', quantity: 5, valueDelta: -50, date: at('2127-07-03T03:00:00Z') },
      { itemId: 'gkp', warehouseId: 'A', movementType: 'Out', quantity: 9, valueDelta: -90, date: at('2127-07-03T03:00:00Z'), isCancelled: true },
      { itemId: 'brn', warehouseId: 'B', movementType: 'AdjustmentOut', quantity: 3, valueDelta: -30, date: at('2127-07-10T03:00:00Z') },
    ];
    const db = fakeDb({
      warehouses: [{ id: 'A' }, { id: 'B' }],
      items: [{ id: 'gkp', currentStock: 45, stockValue: 450 }, { id: 'brn', currentStock: 0, stockValue: 0 }],
      live: [{ itemId: 'gkp', warehouseId: 'A', currentStock: 30 }, { itemId: 'gkp', warehouseId: 'B', currentStock: 15 }],
      movements,
    });
    for (const day of ['2127-06-01', '2127-06-19', '2127-06-30', '2127-07-09', '2127-07-31']) {
      const legacy = await qtyAsOfByWarehouse(db, { warehouseIds: ['A', 'B'], day });
      const asOf = await stockAsOf(db, { day, includeInactive: true });
      for (const [key, qty] of legacy) {
        const [itemId, wh] = key.split('::');
        const found = asOf.find((a) => a.itemId === itemId)?.warehouses.find((w) => w.warehouseId === wh)?.qty ?? dec(0);
        expect(found.toNumber(), `${key} on ${day}`).toBe(qty.toNumber());
      }
      for (const a of asOf) {
        expect(a.warehouses.reduce((s, w) => s.plus(w.qty), dec(0)).toNumber(), `${a.itemId} on ${day}`)
          .toBe([...legacy].filter(([k]) => k.startsWith(`${a.itemId}::`)).reduce((s, [, q]) => s.plus(q), dec(0)).toNumber());
      }
      expect(legacy.has(stockKey('gkp', 'A'))).toBe(true);
    }
  });
});
