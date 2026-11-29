import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { allocateLanded, landedAllocationRows } from '../purchaseLandedCost';
import { PI_LANDED_COST_NO_BASIS, allocateLandedCost } from '../purchaseInvoiceCalc';
import { BusinessError } from '../../utils/errors';

const fixed = (rows: Decimal[][]) => rows.map((r) => r.map((v) => v.toFixed(2)));

describe('allocateLanded (E5-R14)', () => {
  // Gabah DPP 50 jt, karung DPP 10 jt (after potongan 0).
  const targets = [{ quantity: 10_000, rate: 5_000 }, { quantity: 1_000, rate: 10_000 }];

  it('gives each target exactly the share allocateLandedCost gives the whole pool, so posting does not change', () => {
    const a = allocateLanded(targets, [3_000_000, 100_000]);
    expect(a.shares.map((v) => v.toFixed(2))).toEqual(allocateLandedCost(targets, 3_100_000).map((v) => v.toFixed(2)));
    expect(fixed(a.bySource)).toEqual([['2500000.00', '500000.00'], ['83333.33', '16666.67']]);
    expect(a.bases.map((v) => v.toFixed(2))).toEqual(['50000000.00', '10000000.00']);
  });

  it('adds up both ways when the sources round apart: per target to its share, per source to its amount', () => {
    const three = [{ quantity: 1, rate: 1 }, { quantity: 1, rate: 1 }, { quantity: 1, rate: 1 }];
    const a = allocateLanded(three, ['0.10', '0.10']);
    // The pool 0,20 by thirds: 0,07 / 0,07 / 0,06; the first source alone 0,03 / 0,03 / 0,04.
    expect(a.shares.map((v) => v.toFixed(2))).toEqual(['0.07', '0.07', '0.06']);
    expect(fixed(a.bySource)).toEqual([['0.03', '0.03', '0.04'], ['0.04', '0.04', '0.02']]);
    a.bySource.forEach((row) => expect(row.reduce((s, v) => s.plus(v), new Decimal(0)).toFixed(2)).toBe('0.10'));
  });

  it('keeps a negative source (a deduction) and returns zeros without sources', () => {
    expect(fixed(allocateLanded(targets, [-600_000]).bySource)).toEqual([['-500000.00', '-100000.00']]);
    const none = allocateLanded(targets, []);
    expect([none.shares.map((v) => v.toFixed(2)), none.bySource]).toEqual([['0.00', '0.00'], []]);
  });

  it('refuses a pool with no DPP to weigh it by (PI_LANDED_COST_NO_BASIS)', () => {
    let code: string | undefined;
    try {
      allocateLanded([{ quantity: 10, rate: 0 }], [100]);
    } catch (e) {
      code = e instanceof BusinessError ? e.code : undefined;
    }
    expect(code).toBe(PI_LANDED_COST_NO_BASIS);
  });
});

describe('landedAllocationRows', () => {
  it('names the source line (null = biayaLain) and the target STT line and Revaluation, leaving zeros out', () => {
    const a = allocateLanded([{ quantity: 1, rate: 100 }, { quantity: 1, rate: 0 }], [50, 10]);
    const rows = landedAllocationRows(a, ['angkut', null], [
      { goodsReceiptItemId: 'gri-a', stockMovementId: 'rev-a' },
      { goodsReceiptItemId: 'gri-b', stockMovementId: null },
    ]);
    expect(rows.map((r) => [r.purchaseInvoiceItemId, r.goodsReceiptItemId, r.amount.toFixed(2), r.basisValue.toFixed(2), r.stockMovementId])).toEqual([
      ['angkut', 'gri-a', '50.00', '100.00', 'rev-a'],
      [null, 'gri-a', '10.00', '100.00', 'rev-a'],
    ]);
  });
});
