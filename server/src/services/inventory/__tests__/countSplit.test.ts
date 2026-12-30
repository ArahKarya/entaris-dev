import { describe, it, expect } from 'vitest';
import { splitCountDifference } from '../countSplit';

const split = (difference: number, value: string, limitQty: number | string) => {
  const s = splitCountDifference({ difference, value, limitQty });
  return [s.normalQty.toString(), s.aboveQty.toString(), s.normalValue.toFixed(2), s.aboveValue.toFixed(2)];
};

describe('splitCountDifference', () => {
  it('is all normal up to the limit, and splits quantity and value above it', () => {
    expect(split(-30, '-300000', 50)).toEqual(['-30', '0', '-300000.00', '0.00']);
    expect(split(-50, '-500000', 50)).toEqual(['-50', '0', '-500000.00', '0.00']);
    expect(split(-80, '-800000', 50)).toEqual(['-50', '-30', '-500000.00', '-300000.00']);
  });

  it('splits a surplus the same way', () => {
    expect(split(80, '800000', 50)).toEqual(['50', '30', '500000.00', '300000.00']);
  });

  it('is all above without a limit, and treats a negative remaining limit as none', () => {
    expect(split(-7, '-70', 0)).toEqual(['0', '-7', '0.00', '-70.00']);
    expect(split(-7, '-70', -3)).toEqual(['0', '-7', '0.00', '-70.00']);
  });

  it('rounds the part above and lets the normal part take the rest', () => {
    expect(split(-3, '-100', 2)).toEqual(['-2', '-1', '-66.67', '-33.33']);
  });

  it('keeps 0 for no difference and for goods without value', () => {
    expect(split(0, '0', 5)).toEqual(['0', '0', '0.00', '0.00']);
    expect(split(-10, '0', 4)).toEqual(['-4', '-6', '0.00', '0.00']);
  });
});
