import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  PI_LINE_STT_MISMATCH,
  PI_MATCH_APPROVAL_NOTE_REQUIRED,
  PI_MATCH_OVERRIDE_REQUIRED,
  PI_QTY_OVER_RECEIPT,
  PI_RECEIPT_LEGACY_BACKFILL,
  assertWithinUnbilled,
  resolveMatchOverride,
  softVariancesOf,
  resolveLinkedLines,
  type MatchableLine,
  unbilledQtyOf,
  type ReceiptLineForMatch,
} from '../purchaseInvoiceMatch';
import { computeThreeWayMatch, type MatchLineInput } from '../threeWayMatch';
import { PI_PARTIAL_REFAKSI, PI_RECEIPT_LINE_BILLED, assertPartialWithoutRefaksi } from '../purchaseBilling';

const stt = (over: Partial<ReceiptLineForMatch> = {}): ReceiptLineForMatch => ({
  id: 'gri-1', sttNumber: 'STT-1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1',
  warehouseName: 'Gudang 1', quantity: new Decimal(10_000), unit: 'kg', qtyInvoiced: new Decimal(0), qtyReturnedUnbilled: new Decimal(0),
  isLegacyBackfill: false, ...over,
});
const receipts = (...rows: ReceiptLineForMatch[]) => new Map(rows.map((r) => [r.id, r]));
const line = (over: Partial<MatchableLine> = {}): MatchableLine => ({ itemName: 'Gabah', quantity: 10_000, goodsReceiptItemId: 'gri-1', ...over });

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

  it('takes the STT unit and refuses another one (11 Ton on a 10.000 kg STT line)', () => {
    expect(resolveLinkedLines([line()], receipts(stt()))[0].unit).toBe('kg');
    expect(resolveLinkedLines([line({ unit: ' KG ' })], receipts(stt()))[0].unit).toBe('kg');
    expect(codeOf(() => resolveLinkedLines([line({ unit: 'Ton', quantity: 11 })], receipts(stt())))).toBe(PI_LINE_STT_MISMATCH);
  });
});

describe('unbilledQtyOf / assertWithinUnbilled', () => {
  it('is the quantity less what active invoices cover and what was returned straight from the STT (E5-R12)', () => {
    expect(unbilledQtyOf(stt({ qtyInvoiced: new Decimal(4_000) })).toNumber()).toBe(6_000);
    expect(unbilledQtyOf(stt({ qtyInvoiced: new Decimal(4_000), qtyReturnedUnbilled: new Decimal(1_000) })).toNumber()).toBe(5_000);
  });

  it('a partial billing of 600 leaves 400: 400 passes, 401 is refused', () => {
    const after600 = receipts(stt({ quantity: new Decimal(1_000), qtyInvoiced: new Decimal(600) }));
    expect(() => assertWithinUnbilled([line({ quantity: 400 })], after600)).not.toThrow();
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 401 })], after600))).toBe(PI_QTY_OVER_RECEIPT);
  });

  it('accepts the full remainder and refuses more (PI 11.000 on STT 10.000)', () => {
    expect(() => assertWithinUnbilled([line()], receipts(stt()))).not.toThrow();
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 11_000 })], receipts(stt())))).toBe(PI_QTY_OVER_RECEIPT);
  });

  it('adds up several lines of one STT line and uses the received weight after refaksi', () => {
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 6_000 }), line({ quantity: 5_000 })], receipts(stt())))).toBe(PI_QTY_OVER_RECEIPT);
    expect(() => assertWithinUnbilled([line({ quantity: 11_000, timbanganDiterima: 9_800 })], receipts(stt()))).not.toThrow();
  });

  it('compares the quantity rounded to the 3 decimals the line stores (10000.1 - 0.3 on STT 9.999,8)', () => {
    const receipt = receipts(stt({ quantity: new Decimal('9999.8') }));
    expect(10000.1 - 0.3).toBeGreaterThan(9999.8);
    expect(() => assertWithinUnbilled([line({ quantity: 10000.1, timbanganDiterima: 10000.1 - 0.3 })], receipt)).not.toThrow();
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 9999.8006 })], receipt))).toBe(PI_QTY_OVER_RECEIPT);
  });

  it('refuses any quantity on a line already billed in full with PI_RECEIPT_LINE_BILLED', () => {
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 1 })], receipts(stt({ qtyInvoiced: new Decimal(10_000) }))))).toBe(PI_RECEIPT_LINE_BILLED);
  });

  it('refuses a legacy backfill STT line, which never accrued (its goods came in through the old invoice)', () => {
    expect(codeOf(() => assertWithinUnbilled([line({ quantity: 1 })], receipts(stt({ isLegacyBackfill: true }))))).toBe(PI_RECEIPT_LEGACY_BACKFILL);
  });
});

describe('assertPartialWithoutRefaksi (owner decision #13)', () => {
  it('refuses refaksi on a partial billing, allows it on a final or empty mode', () => {
    expect(codeOf(() => assertPartialWithoutRefaksi([{ billingMode: 'partial', refaksi: 20 }]))).toBe(PI_PARTIAL_REFAKSI);
    expect(() => assertPartialWithoutRefaksi([{ billingMode: 'partial', refaksi: 0 }, { billingMode: 'final', refaksi: 20 }, { refaksi: 5 }])).not.toThrow();
  });
});

const matchLine = (over: Partial<MatchLineInput> = {}): MatchLineInput => ({
  key: 'l1', itemName: 'Gabah', invoiceQty: 100, invoiceUnitPrice: 6000, receiptQty: 100, sttNumber: 'STT-1',
  poItemId: 'poi1', poNumber: 'PO-1', orderedQty: 100, poUnitPrice: 6000, otherBilledQty: 0, ...over,
});

describe('softVariancesOf', () => {
  it('counts a price above the PO beyond tolerance, not one below it or within it', () => {
    const r = computeThreeWayMatch([
      matchLine({ key: 'up', invoiceUnitPrice: 6300 }),
      matchLine({ key: 'down', invoiceUnitPrice: 5700, poItemId: 'poi2' }),
      matchLine({ key: 'within', invoiceUnitPrice: 6120, poItemId: 'poi3' }),
    ]);
    expect(r.lines.map((l) => l.status)).toEqual(['price', 'price', 'match']);
    expect(softVariancesOf(r).map((v) => [v.kind, v.key])).toEqual([['price', 'up']]);
  });

  it('counts an over-billed PO line once, however many invoice lines it has', () => {
    const r = computeThreeWayMatch([
      matchLine({ key: 'a', invoiceQty: 60, receiptQty: 60, otherBilledQty: 50 }),
      matchLine({ key: 'b', invoiceQty: 40, receiptQty: 40, otherBilledQty: 50 }),
    ]);
    expect(softVariancesOf(r)).toMatchObject([{ kind: 'overBilled', key: 'a', otherBilledQty: 50, overOrderedQty: 50 }]);
  });

  it('a qty below the STT (refaksi) is no soft variance', () => {
    expect(softVariancesOf(computeThreeWayMatch([matchLine({ invoiceQty: 95 })]))).toEqual([]);
  });

  it('a partial billing below the STT is no quantity difference; a final one is still shown (E5-R12)', () => {
    const r = computeThreeWayMatch([
      matchLine({ key: 'p', invoiceQty: 60, billingMode: 'partial' }),
      matchLine({ key: 'f', invoiceQty: 60, billingMode: 'final', poItemId: 'poi2' }),
      matchLine({ key: 'over', invoiceQty: 110, receiptQty: 100, orderedQty: 200, billingMode: 'partial', poItemId: 'poi3' }),
    ]);
    expect(r.lines.map((l) => l.status)).toEqual(['match', 'qty', 'qty']);
  });
});

describe('resolveMatchOverride', () => {
  const variances = softVariancesOf(computeThreeWayMatch([matchLine({ invoiceUnitPrice: 6300 })]));
  const approval = (note: string) => ({ requestId: 'req-1', approverId: 'approver', note });

  it('needs nothing without variances', () => {
    expect(resolveMatchOverride([], { userId: 'u1' })).toBeNull();
  });

  it('takes the poster reason of >= 10 characters, trimmed', () => {
    expect(codeOf(() => resolveMatchOverride(variances, { userId: 'u1' }))).toBe(PI_MATCH_OVERRIDE_REQUIRED);
    expect(codeOf(() => resolveMatchOverride(variances, { userId: 'u1', reason: '  naik  ' }))).toBe(PI_MATCH_OVERRIDE_REQUIRED);
    expect(resolveMatchOverride(variances, { userId: 'u1', reason: ' Harga naik sesuai surat ' }))
      .toEqual({ reason: 'Harga naik sesuai surat', by: 'u1', via: 'reason', requestId: null });
  });

  it('on approval the note is the reason, the payload reason does not stand in for it', () => {
    expect(codeOf(() => resolveMatchOverride(variances, { userId: 'u1', reason: 'Harga naik sesuai surat', approval: approval('ok') })))
      .toBe(PI_MATCH_APPROVAL_NOTE_REQUIRED);
    expect(resolveMatchOverride(variances, { userId: 'u1', approval: approval('Disetujui, harga pasar naik') }))
      .toEqual({ reason: 'Disetujui, harga pasar naik', by: 'approver', via: 'approval', requestId: 'req-1' });
  });
});
