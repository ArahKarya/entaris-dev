import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { linesWithUnsurePrice, pairNoteLines, type NoteLineData } from '../deliveryOrderLines';

const old = (id: string, itemName: string, stockMovementId: string | null = null, inventoryItemId: string | null = null) =>
  ({ id, itemName, unit: 'Kg', stockMovementId, inventoryItemId, quantity: new Prisma.Decimal(1) });
const line = (itemName: string, inventoryItemId: string | null = null, unit = 'Kg'): NoteLineData => ({
  itemName, inventoryItemId, warehouseId: null, quantity: 1, unit, description: null, stockMovementId: null, salesOrderItemId: null,
});
const pairs = (...args: Parameters<typeof pairNoteLines>) => [...pairNoteLines(...args)].sort(([a], [b]) => a - b);

describe('pairNoteLines', () => {
  it('a kept movement decides, also between two lines of the same item in another order', () => {
    const olds = [old('a', 'Beras', 'm-a', 'rice'), old('b', 'Beras', 'm-b', 'rice')];
    expect(pairs(olds, [line('Beras', 'rice'), line('Beras', 'rice')], new Map([[0, 'm-b']]))).toEqual([[0, 'b'], [1, 'a']]);
  });

  it('else the item, or the name and unit of a free line, each old line once', () => {
    const olds = [old('a', 'Beras', 'm-a', 'rice'), old('s', 'Karung ')];
    expect(pairs(olds, [line('karung'), line('Beras Super', 'rice'), line('Beras', 'rice')], new Map())).toEqual([[0, 's'], [1, 'a']]);
    expect(pairs(olds, [line('Karung', null, 'Pcs')], new Map())).toEqual([]);
  });
});

describe('linesWithUnsurePrice', () => {
  const priced = (id: string, quantity: number, price: number | null, warehouseId = 'A') => ({
    ...old(id, 'Beras', null, 'rice'), quantity: new Prisma.Decimal(quantity), warehouseId,
    price: price === null ? null : new Prisma.Decimal(price), priceDiscount: null, priceTaxPct: null,
  });
  const now = (quantity: number, warehouseId = 'A'): NoteLineData => ({ ...line('Beras', 'rice'), quantity, warehouseId });
  const unsure = (olds: ReturnType<typeof priced>[], news: NoteLineData[]) => [...linesWithUnsurePrice(olds, news, pairNoteLines(olds, news, new Map()))].sort();
  const [a, b] = [priced('a', 100, 1000), priced('b', 50, 2000)];

  it('a changed quantity between lines of different prices is a guess', () => {
    expect(unsure([a, b], [now(60)])).toEqual([0]);
    expect(unsure([a, b], [now(90), now(60)])).toEqual([0, 1]);
    expect(unsure([a, priced('c', 100, 2000)], [now(100)])).toEqual([0]);
    expect(unsure([a, priced('b', 50, 2000, 'B')], [now(60, 'C')])).toEqual([0]);
  });

  it('an equal quantity, the only line left, one price, or another warehouse is not', () => {
    expect(unsure([a, b], [now(50)])).toEqual([]);
    expect(unsure([a, b], [now(60), now(100)])).toEqual([]);
    expect(unsure([a, priced('b', 50, 1000)], [now(60)])).toEqual([]);
    expect(unsure([a, priced('c', 100, 2000)], [now(100), now(100)])).toEqual([]);
    expect(unsure([a], [now(60), now(30)])).toEqual([]);
  });
});
