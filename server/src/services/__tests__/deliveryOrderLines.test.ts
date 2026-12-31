import { describe, expect, it } from 'vitest';
import { pairNoteLines, type NoteLineData } from '../deliveryOrderLines';

const old = (id: string, itemName: string, stockMovementId: string | null = null, inventoryItemId: string | null = null) =>
  ({ id, itemName, unit: 'Kg', stockMovementId, inventoryItemId });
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
