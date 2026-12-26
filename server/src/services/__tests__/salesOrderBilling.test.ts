/** The part of a Sales Order's header discount and charges an Invoice of its deliveries takes (UI audit finding 5). */
import { describe, expect, it } from 'vitest';
import { headerShare } from '../salesOrderBilling';

const share = (total: number, subtotal: number, billed: number, amount: number, taken = 0) =>
  headerShare(total, subtotal, billed, amount, taken).toNumber();

describe('headerShare', () => {
  it('gives the whole amount to an order delivered at once', () => {
    expect(share(500_000, 10_000_000, 0, 10_000_000)).toBe(500_000);
  });

  it('splits by the value delivered, and the parts add up to the total', () => {
    const parts = [share(100_000, 3_000_000, 0, 1_000_000), share(100_000, 3_000_000, 1_000_000, 1_000_000, 33_333), share(100_000, 3_000_000, 2_000_000, 1_000_000, 66_667)];
    expect(parts).toEqual([33_333, 33_334, 33_333]);
  });

  it('keeps cents of the total on the last part', () => {
    expect(share(100.5, 200, 0, 100) + share(100.5, 200, 100, 100, 50)).toBe(100.5);
  });

  it('never passes the total when more is delivered than ordered', () => {
    expect(share(100_000, 1_000_000, 0, 1_500_000)).toBe(100_000);
    expect(share(100_000, 1_000_000, 1_000_000, 500_000, 100_000)).toBe(0);
  });

  it('takes only what is left when an earlier invoice took more than its part', () => {
    expect(share(100_000, 1_000_000, 500_000, 500_000, 80_000)).toBe(20_000);
    expect(share(100_000, 1_000_000, 500_000, 500_000, 100_000)).toBe(0);
  });

  it('does not catch up on an earlier invoice without the discount', () => {
    expect(share(100_000, 1_000_000, 500_000, 500_000, 0)).toBe(50_000);
  });

  it('splits a negative charge the same way', () => {
    expect(share(-90_000, 900_000, 0, 300_000)).toBe(-30_000);
    expect(share(-90_000, 900_000, 300_000, 600_000, -80_000)).toBe(-10_000);
  });

  it('is 0 for an order without value or a note without prices', () => {
    expect(share(100_000, 0, 0, 0)).toBe(0);
    expect(share(100_000, 1_000_000, 0, 0)).toBe(0);
  });
});
