import { describe, it, expect, afterEach, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  assertReceiptLineMatchesPo, assertReceiptLineOnPo, GR_OVER_RECEIPT, GR_PO_ITEM_MISMATCH, GR_PO_LINE_REQUIRED, GR_PO_UNIT_MISMATCH, overReceiptError, receiptOverages,
  type ReceiptPoLine,
} from '../receiptPoCheck';

vi.mock('../../../lib/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

afterEach(() => vi.unstubAllEnvs());

const po = (extra: Partial<ReceiptPoLine> = {}): ReceiptPoLine => ({
  itemName: 'Gabah', unit: 'Kg', inventoryItemId: 'item-1', quantity: new Prisma.Decimal('10000.000'), qtyReceived: '0', ...extra,
});
const line = (quantity: number, extra: Partial<{ unit: string; inventoryItemId: string; purchaseOrderItemId: string | null }> = {}) => ({
  itemName: 'Gabah', unit: 'Kg', inventoryItemId: 'item-1', quantity, purchaseOrderItemId: 'pol-1', ...extra,
});

const PO = { poNumber: 'PO-1', stockUnit: 'Kg' };

describe('assertReceiptLineMatchesPo', () => {
  it('accepts the PO line item in its unit, case and spaces of the unit ignored', () => {
    expect(() => assertReceiptLineMatchesPo(line(1, { unit: ' kg' }), po(), PO)).not.toThrow();
  });

  it('accepts any item on a PO line without one (owner decision #4)', () => {
    expect(() => assertReceiptLineMatchesPo(line(1, { inventoryItemId: 'item-9' }), po({ inventoryItemId: null }), PO)).not.toThrow();
  });

  it('refuses another item: GR_PO_ITEM_MISMATCH', () => {
    expect(() => assertReceiptLineMatchesPo(line(1, { inventoryItemId: 'item-2' }), po(), PO))
      .toThrow(expect.objectContaining({ code: GR_PO_ITEM_MISMATCH }));
  });

  it('refuses another unit: GR_PO_UNIT_MISMATCH (no conversion, owner decision #5)', () => {
    expect(() => assertReceiptLineMatchesPo(line(1), po({ unit: 'Ton' }), PO))
      .toThrow(expect.objectContaining({ code: GR_PO_UNIT_MISMATCH }));
  });
});

describe('assertReceiptLineOnPo', () => {
  it('accepts a line linked to a PO line', () => {
    expect(() => assertReceiptLineOnPo(line(1), 'PO-1')).not.toThrow();
  });

  it('refuses a line without a PO line: GR_PO_LINE_REQUIRED naming the PO', () => {
    for (const purchaseOrderItemId of [null, undefined]) {
      expect(() => assertReceiptLineOnPo(line(50_000, { purchaseOrderItemId: purchaseOrderItemId as null }), 'PO-1'))
        .toThrow(expect.objectContaining({ code: GR_PO_LINE_REQUIRED, message: expect.stringContaining("Baris STT 'Gabah' tidak terhubung ke baris PO PO-1.") }));
    }
  });
});

describe('receiptOverages', () => {
  const lines = (map: Record<string, ReceiptPoLine>) => new Map(Object.entries(map));

  it('PO 10.000 kg: 12.000 is 2.000 over, 10.000 is not (PRD acceptance)', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    const [o] = receiptOverages([line(12_000)], lines({ 'pol-1': po() }));
    expect(o).toMatchObject({ purchaseOrderItemId: 'pol-1', itemName: 'Gabah', unit: 'Kg' });
    expect([o.ordered, o.receivedBefore, o.incoming, o.limit, o.remaining, o.excess].map(Number)).toEqual([10_000, 0, 12_000, 10_000, 10_000, 2_000]);
    expect(receiptOverages([line(10_000)], lines({ 'pol-1': po() }))).toEqual([]);
  });

  it('sums the lines of one PO line and counts what was received before', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    const received = po({ qtyReceived: '10000' });
    const [o] = receiptOverages([line(3_000), line(2_000)], lines({ 'pol-1': received }));
    expect([o.incoming, o.remaining, o.excess].map(Number)).toEqual([5_000, 0, 5_000]);
    expect(receiptOverages([line(3_000), line(2_000)], lines({ 'pol-1': po({ qtyReceived: '5000' }) }))).toEqual([]);
  });

  it('allows up to the tolerance: 10.200 at 2% passes, 10.201 does not', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '2');
    expect(receiptOverages([line(10_200)], lines({ 'pol-1': po() }))).toEqual([]);
    expect(receiptOverages([line(10_201)], lines({ 'pol-1': po() }))[0].excess.toNumber()).toBe(1);
  });

  it('leaves out lines without a PO-line link', () => {
    expect(receiptOverages([line(99_999, { purchaseOrderItemId: null })], lines({ 'pol-1': po() }))).toEqual([]);
  });

  it('names the remaining qty in the GR_OVER_RECEIPT error', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    const [o] = receiptOverages([line(5_000)], lines({ 'pol-1': po({ qtyReceived: '8000' }) }));
    const err = overReceiptError(o, 'PO-213301-0001');
    expect(err).toMatchObject({ code: GR_OVER_RECEIPT });
    expect(err.message).toBe(
      "Qty STT untuk 'Gabah' melebihi sisa PO PO-213301-0001: dipesan 10000 Kg, sudah diterima 8000, sisa 2000, STT ini 5000. " +
        'Ubah PO, atau minta pemegang hak Lewati antrian persetujuan menerima dengan alasan.',
    );
  });
});
