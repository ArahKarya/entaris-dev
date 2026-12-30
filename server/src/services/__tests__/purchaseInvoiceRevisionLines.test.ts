import { describe, it, expect } from 'vitest';
import {
  PI_REVISE_AMOUNT_DRIFT,
  PI_REVISE_LANDED_NO_RECEIPT,
  matchOwnReceiptMovements,
  planPurchaseInvoiceRevision,
  type StoredRevisionLine,
} from '../purchaseInvoiceRevisionLines';
import { BusinessError } from '../../utils/errors';

const line = (over: Partial<StoredRevisionLine> & { id: string }): StoredRevisionLine => ({
  itemName: over.id, inventoryItemId: 'item', goodsReceiptItemId: `gri-${over.id}`, isLandedCost: false,
  quantity: 1_000, rate: 6_000, discount: 0, taxPct: 0, pphPct: 0, potonganItem: 0, amount: 6_000_000, landedShare: 0,
  vatTreatment: null, vatSharePct: null, vatAmount: null, vatCredited: 0,
  ...over,
});

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof BusinessError) return e.code ?? e.message;
    throw e;
  }
  return 'NO_ERROR';
}

describe('planPurchaseInvoiceRevision (E5-R13)', () => {
  it('recomputes the revised line with computePurchaseItem: discount, PPN, PPh and potongan', () => {
    const plan = planPurchaseInvoiceRevision([line({ id: 'a' })], [{ itemId: 'a', newRate: 6_500, discount: 10, taxPct: 11, pphPct: 2, potonganItem: 50_000 }]);
    // DPP 1.000 x 6.500 x 0,9 = 5.850.000; + PPN 643.500 − PPh 117.000 − 50.000 = 6.326.500.
    expect(plan.lines[0]!.next.amount.toFixed(2)).toBe('6326500.00');
    expect(plan.lines[0]!.delta.toFixed(2)).toBe('326500.00');
    expect(plan.totalDelta.toFixed(2)).toBe('326500.00');
    expect(plan.potonganTotal.toFixed(2)).toBe('50000.00');
  });

  it('keeps the stored terms a request leaves out', () => {
    const plan = planPurchaseInvoiceRevision([line({ id: 'a', taxPct: 11, amount: 6_660_000 })], [{ itemId: 'a', newRate: 6_500 }]);
    expect(plan.lines[0]!.next.taxPct.toString()).toBe('11');
    expect(plan.lines[0]!.next.amount.toFixed(2)).toBe('7215000.00');
    expect(plan.lines[0]!.delta.toFixed(2)).toBe('555000.00');
  });

  it('uses the stored landed share for the old value and keeps it: an unrevised line has delta 0', () => {
    // Shares as an amount-weighted backfill left them, not today's DPP weights.
    const plan = planPurchaseInvoiceRevision([
      line({ id: 'a', landedShare: 180_000 }),
      line({ id: 'b', quantity: 500, amount: 3_000_000, landedShare: 120_000 }),
      line({ id: 'h', inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: true, quantity: 1, rate: 300_000, amount: 300_000, landedShare: null }),
    ], [{ itemId: 'a', newRate: 6_500 }]);
    expect(plan.lines.map((l) => [l.line.id, l.kind, l.delta.toFixed(2), l.next.landedShare.toFixed(2)])).toEqual([
      ['a', 'receipt', '500000.00', '180000.00'],
      ['b', 'receipt', '0.00', '120000.00'],
      ['h', 'landed', '0.00', '0.00'],
    ]);
    expect(plan.totalDelta.toFixed(2)).toBe('500000.00');
  });

  it('classifies goods without STT and service lines', () => {
    const plan = planPurchaseInvoiceRevision([
      line({ id: 'own', goodsReceiptItemId: null }),
      line({ id: 'svc', inventoryItemId: null, goodsReceiptItemId: null, quantity: 1, rate: 1_000_000, amount: 1_000_000 }),
    ], [{ itemId: 'svc', newRate: 900_000 }]);
    expect(plan.lines.map((l) => l.kind)).toEqual(['inventory', 'account']);
    expect(plan.totalDelta.toFixed(2)).toBe('-100000.00');
  });

  it('spreads a landed-cost line\'s change over the STT lines by their DPP after the revision, on top of the stored shares (E5-R14)', () => {
    // Shares as posted 180.000 / 120.000 (amount-weighted backfill); hauling 300.000 -> 450.000 and
    // line b repriced at the same time: the +150.000 goes by the new DPP 6.000.000 / 4.000.000.
    const plan = planPurchaseInvoiceRevision([
      line({ id: 'a', landedShare: 180_000 }),
      line({ id: 'b', quantity: 500, amount: 3_000_000, landedShare: 120_000 }),
      line({ id: 'h', inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: true, quantity: 1, rate: 300_000, amount: 300_000, landedShare: null }),
    ], [{ itemId: 'h', newRate: 450_000 }, { itemId: 'b', newRate: 8_000 }]);
    expect(plan.lines.map((l) => [l.line.id, l.kind, l.delta.toFixed(2), l.next.landedShare.toFixed(2)])).toEqual([
      ['a', 'receipt', '90000.00', '270000.00'],
      ['b', 'receipt', '1060000.00', '180000.00'],
      ['h', 'landed', '0.00', '0.00'],
    ]);
    // Σ delta = the amount changes: +1.000.000 on b, +150.000 on the hauling.
    expect(plan.totalDelta.toFixed(2)).toBe('1150000.00');
    expect(plan.landed!.sourceLineIds).toEqual(['h']);
    expect(plan.landed!.targetLineIds).toEqual(['a', 'b']);
    expect(plan.landed!.allocation.bySource.map((r) => r.map((v) => v.toFixed(2)))).toEqual([['90000.00', '60000.00']]);
    expect(plan.lines[2]!.next.amount.toFixed(2)).toBe('450000.00');
  });

  it('records no spread change when no landed-cost line changes', () => {
    const plan = planPurchaseInvoiceRevision([
      line({ id: 'a', landedShare: 100_000 }),
      line({ id: 'h', inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: true, quantity: 1, rate: 100_000, amount: 100_000, landedShare: null }),
    ], [{ itemId: 'a', newRate: 6_500 }]);
    expect(plan.landed).toBeNull();
    expect(plan.lines[0]!.next.landedShare.toFixed(2)).toBe('100000.00');
  });

  it('accepts a landed-cost change that cancels out on every STT line: delta 0, the new amounts still stored', () => {
    const hauling = (id: string, amount: number) => line({ id, inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: true, quantity: 1, rate: amount, amount, landedShare: null });
    // Hauling 300.000 -> 450.000 while the STT line goes down by the same 150.000.
    const offset = planPurchaseInvoiceRevision(
      [line({ id: 'a', rate: 10_000, amount: 10_000_000, landedShare: 300_000 }), hauling('h', 300_000)],
      [{ itemId: 'h', newRate: 450_000 }, { itemId: 'a', newRate: 9_850 }],
    );
    expect(offset.lines.map((l) => [l.line.id, l.delta.toFixed(2), l.next.amount.toFixed(2), l.next.landedShare.toFixed(2)])).toEqual([
      ['a', '0.00', '9850000.00', '450000.00'],
      ['h', '0.00', '450000.00', '0.00'],
    ]);
    expect(offset.totalDelta.toFixed(2)).toBe('0.00');
    // Two landed lines moving by +100.000 and −100.000: the pool is 0, both amounts change.
    const swap = planPurchaseInvoiceRevision(
      [line({ id: 'a', landedShare: 500_000 }), hauling('h1', 300_000), hauling('h2', 200_000)],
      [{ itemId: 'h1', newRate: 400_000 }, { itemId: 'h2', newRate: 100_000 }],
    );
    expect(swap.totalDelta.toFixed(2)).toBe('0.00');
    expect(swap.lines.map((l) => l.next.amount.toFixed(2))).toEqual(['6000000.00', '400000.00', '100000.00']);
    expect(swap.landed!.allocation.bySource.map((r) => r.map((v) => v.toFixed(2)))).toEqual([['100000.00'], ['-100000.00']]);
  });

  it('refuses a landed-cost line on an invoice whose goods are not all from STT (PI_REVISE_LANDED_NO_RECEIPT)', () => {
    const landed = line({ id: 'h', inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: true, quantity: 1, rate: 100_000, amount: 100_000 });
    const own = line({ id: 'own', goodsReceiptItemId: null });
    expect(codeOf(() => planPurchaseInvoiceRevision([own, landed], [{ itemId: 'h', newRate: 1 }]))).toBe(PI_REVISE_LANDED_NO_RECEIPT);
    expect(codeOf(() => planPurchaseInvoiceRevision([line({ id: 'a' }), own, landed], [{ itemId: 'h', newRate: 1 }]))).toBe(PI_REVISE_LANDED_NO_RECEIPT);
    // The same invoice can still revise its goods line.
    expect(codeOf(() => planPurchaseInvoiceRevision([own, landed], [{ itemId: 'own', newRate: 6_500 }]))).toBe('NO_ERROR');
  });

  it('refuses an unknown or repeated line, a negative rate and a revision without change', () => {
    const lines = [line({ id: 'a' }), line({ id: 'h', inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: true })];
    expect(codeOf(() => planPurchaseInvoiceRevision(lines, [{ itemId: 'x', newRate: 1 }]))).toMatch(/tidak ditemukan/);
    expect(codeOf(() => planPurchaseInvoiceRevision(lines, [{ itemId: 'a', newRate: 1 }, { itemId: 'a', newRate: 2 }]))).toMatch(/lebih dari sekali/);
    expect(codeOf(() => planPurchaseInvoiceRevision(lines, [{ itemId: 'a', newRate: -1 }]))).toMatch(/negatif/);
    expect(codeOf(() => planPurchaseInvoiceRevision(lines, [{ itemId: 'a', newRate: 6_000 }]))).toMatch(/Tidak ada perubahan harga/);
  });

  it('refuses a revised line whose stored amount left out its own PPN (old revision code): PI_REVISE_AMOUNT_DRIFT', () => {
    // Revised 5.000 -> 5.500 by the code before 7.10b: amount moved by 5 jt only, not 5,55 jt with PPN.
    const drifted = line({ id: 'a', quantity: 10_000, rate: 5_500, taxPct: 11, amount: 60_500_000 });
    expect(codeOf(() => planPurchaseInvoiceRevision([drifted], [{ itemId: 'a', newRate: 5_500, pphPct: 2 }]))).toBe(PI_REVISE_AMOUNT_DRIFT);
    // Same rate, same terms: refused for the drift, not booked as a 550.000 catch-up.
    expect(codeOf(() => planPurchaseInvoiceRevision([drifted], [{ itemId: 'a', newRate: 5_500 }]))).toBe(PI_REVISE_AMOUNT_DRIFT);
    // An unrevised drifted line does not block a revision of another line; a 0,01 rounding gap is not drift.
    const plan = planPurchaseInvoiceRevision([drifted, line({ id: 'b', amount: 6_000_000.01 })], [{ itemId: 'b', newRate: 6_100 }]);
    expect(plan.lines.map((l) => l.delta.toFixed(2))).toEqual(['0.00', '99999.99']);
  });
});

describe('matchOwnReceiptMovements', () => {
  it('pairs each line with one movement of the same item, warehouse and quantity, in order', () => {
    const lines = [
      { id: 'l1', inventoryItemId: 'i', warehouseId: 'w', quantity: 100 },
      { id: 'l2', inventoryItemId: 'i', warehouseId: 'w', quantity: 100 },
      { id: 'l3', inventoryItemId: 'i', warehouseId: 'w', quantity: 50 },
      { id: 'l4', inventoryItemId: 'i', warehouseId: null, quantity: 70 },
    ];
    const movements = [
      { id: 'm1', itemId: 'i', warehouseId: 'w', quantity: '100.000' },
      { id: 'm2', itemId: 'i', warehouseId: 'v', quantity: '100.000' },
      { id: 'm3', itemId: 'i', warehouseId: 'w', quantity: '100.000' },
      { id: 'm4', itemId: 'i', warehouseId: 'x', quantity: '70.000' },
    ];
    expect([...matchOwnReceiptMovements(lines, movements)]).toEqual([['l1', 'm1'], ['l2', 'm3'], ['l4', 'm4']]);
  });
});
