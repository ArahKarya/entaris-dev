import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  PI_LINE_STT_MISMATCH,
  PI_QTY_OVER_RECEIPT,
  assertWithinUnbilled,
  resolveLinkedLines,
  unbilledQtyOf,
  type ReceiptLineForMatch,
} from '../purchaseInvoiceMatch';

const stt = (over: Partial<ReceiptLineForMatch> = {}): ReceiptLineForMatch => ({
  id: 'gri-1', sttNumber: 'STT-1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1',
  warehouseName: 'Gudang 1', quantity: new Decimal(10_000), unit: 'kg', billedQty: new Decimal(0), ...over,
});
const receipts = (...rows: ReceiptLineForMatch[]) => new Map(rows.map((r) => [r.id, r]));
const line = (over: Record<string, unknown> = {}) => ({ itemName: 'Gabah', quantity: 10_000, goodsReceiptItemId: 'gri-1', ...over });

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

describe('resolveLinkedLines', () => {
  it('fills item and warehouse of a linked line from its STT line, without changing the input', () => {
    const input = [line({ inventoryItemId: null, warehouseId: undefined })];
    const [resolved] = resolveLinkedLines(input, receipts(stt()));
    expect(resolved).toMatchObject({ inventoryItemId: 'gabah', warehouseId: 'wh-1' });
    expect(input[0].inventoryItemId).toBeNull();
  });

  it('keeps the same values and leaves unlinked lines alone', () => {
    const service = { itemName: 'Jasa angkut', quantity: 1 };
    const out = resolveLinkedLines([line({ inventoryItemId: 'gabah', warehouseId: 'wh-1' }), service], receipts(stt()));
    expect(out[0]).toMatchObject({ inventoryItemId: 'gabah', warehouseId: 'wh-1' });
    expect(out[1]).toBe(service);
  });

  it('refuses another item, another warehouse, or an unknown STT line', () => {
    expect(codeOf(() => resolveLinkedLines([line({ inventoryItemId: 'beras' })], receipts(stt())))).toBe(PI_LINE_STT_MISMATCH);
    expect(codeOf(() => resolveLinkedLines([line({ warehouseId: 'wh-2' })], receipts(stt())))).toBe(PI_LINE_STT_MISMATCH);
    expect(codeOf(() => resolveLinkedLines([line({ goodsReceiptItemId: 'gri-x' })], receipts(stt())))).toBe(PI_LINE_STT_MISMATCH);
  });
});

describe('unbilledQtyOf / assertWithinUnbilled', () => {
  it('is the quantity less what active invoices already bill', () => {
    expect(unbilledQtyOf(stt({ billedQty: new Decimal(4_000) })).toNumber()).toBe(6_000);
  });

  it('accepts the full remainder and refuses more (PI 11.000 on STT 10.000)', () => {
    expect(() => assertWithinUnbilled([line()], receipts(stt()))).not.toThrow();
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 11_000 })], receipts(stt())))).toBe(PI_QTY_OVER_RECEIPT);
  });

  it('adds up several lines of one STT line and uses the received weight after refaksi', () => {
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 6_000 }), line({ quantity: 5_000 })], receipts(stt())))).toBe(PI_QTY_OVER_RECEIPT);
    expect(() => assertWithinUnbilled([line({ quantity: 11_000, timbanganDiterima: 9_800 })], receipts(stt()))).not.toThrow();
  });

  it('refuses any quantity on a line already billed in full', () => {
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 1 })], receipts(stt({ billedQty: new Decimal(10_000) }))))).toBe(PI_QTY_OVER_RECEIPT);
  });
});
