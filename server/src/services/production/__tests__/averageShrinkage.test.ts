import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { shrinkagePct, shrinkageWindowStart, type RunMass } from '../averageShrinkage';

const run = (inputKg: number, mainKg: number, byProductKg = 0): RunMass =>
  ({ inputKg: new Decimal(inputKg), mainKg: new Decimal(mainKg), byProductKg: new Decimal(byProductKg), itemIds: new Set() });

describe('shrinkagePct', () => {
  it('adds the masses up first: a small run with a high loss hardly counts', () => {
    expect(shrinkagePct([run(100_000, 92_000, 2_000)]).toString()).toBe('6');
    expect(shrinkagePct([run(99_000, 99_000), run(1_000, 0.001)]).toString()).toBe('1');
  });
  it('is never below 0 and keeps 4 decimals', () => {
    expect(shrinkagePct([run(1_000, 1_100)]).toString()).toBe('0');
    expect(shrinkagePct([run(3, 2)]).toString()).toBe('33.3333');
    expect(shrinkagePct([]).toString()).toBe('0');
  });
});

describe('shrinkageWindowStart', () => {
  it('is the same day a year earlier, 28 February for a leap day', () => {
    expect(shrinkageWindowStart('2026-10-15')).toBe('2025-10-15');
    expect(shrinkageWindowStart('2028-02-29')).toBe('2027-02-28');
    expect(shrinkageWindowStart('2028-02-01')).toBe('2027-02-01');
  });
});
