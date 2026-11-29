import { describe, expect, it } from 'vitest';
import { allocateLandedCost, defaultItem, landedCostBasis, type InvoiceItem } from './invoice-item';

const line = (over: Partial<InvoiceItem>): InvoiceItem => ({ ...defaultItem('material'), ...over });

describe('landed-cost spread (mirror of the server, E5-R10)', () => {
  const gabah = line({ timbanganDiterima: 10_000, rate: 5000 });
  const karung = line({ timbanganDiterima: 1000, rate: 10_000, taxPct: 11 });

  it('weighs by DPP: subtotal minus potongan, without PPN/PPh', () => {
    expect(landedCostBasis(line({ timbanganDiterima: 1000, rate: 6000, taxPct: 11, pphPct: 2, potonganItem: 100_000 }))).toBe(5_900_000);
  });

  it('gives karung (DPP 10 jt) 500 rb of 3 jt hauling next to gabah 50 jt', () => {
    expect(allocateLandedCost([gabah, karung], 3_000_000)).toEqual([2_500_000, 500_000]);
  });

  it('puts the rounding remainder on the last line', () => {
    const one = line({ timbanganDiterima: 1, rate: 1 });
    expect(allocateLandedCost([one, one, one], 1000)).toEqual([333.33, 333.33, 333.34]);
  });

  it('returns null for a pool without a basis, zeros without a pool', () => {
    expect(allocateLandedCost([line({ timbanganDiterima: 1, rate: 0 })], 100)).toBeNull();
    expect(allocateLandedCost([line({ timbanganDiterima: 1, rate: 0 })], 0)).toEqual([0]);
  });
});
