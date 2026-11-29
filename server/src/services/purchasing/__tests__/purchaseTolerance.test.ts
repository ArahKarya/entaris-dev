import { describe, it, expect, afterEach, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  PI_PRICE_TOLERANCE_PCT, PI_QTY_TOLERANCE_PCT, receiptOverTolerancePct, receiptQtyLimit,
} from '../purchaseTolerance';
import { MATCH_PRICE_TOLERANCE_PCT, MATCH_QTY_TOLERANCE_PCT } from '../../threeWayMatch';

vi.mock('../../../lib/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

afterEach(() => vi.unstubAllEnvs());

describe('receiptOverTolerancePct', () => {
  it('is 0 without RECEIPT_OVER_TOLERANCE_PCT (owner decision #1)', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '');
    expect(receiptOverTolerancePct().toNumber()).toBe(0);
  });

  it('reads the env on every call, so it changes without a restart of the module', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '2');
    expect(receiptOverTolerancePct().toNumber()).toBe(2);
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', ' 0.5 ');
    expect(receiptOverTolerancePct().toNumber()).toBe(0.5);
  });

  it('falls back to 0 for a value that is not a number >= 0 (a typo never lets everything through)', () => {
    for (const bad of ['abc', '-1', 'Infinity', '2%']) {
      vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', bad);
      expect(receiptOverTolerancePct().toNumber(), bad).toBe(0);
    }
  });
});

describe('receiptQtyLimit', () => {
  it('is the ordered qty at 0% (PRD acceptance: PO 10.000 kg)', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '0');
    expect(receiptQtyLimit(10_000).toNumber()).toBe(10_000);
  });

  it('adds the tolerance: 10.000 kg at 2% -> 10.200', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '2');
    expect(receiptQtyLimit(new Prisma.Decimal('10000.000')).toNumber()).toBe(10_200);
  });

  it('rounds down to 3 decimals, never above the exact limit', () => {
    vi.stubEnv('RECEIPT_OVER_TOLERANCE_PCT', '3.3333');
    expect(receiptQtyLimit('1.234').toFixed(4)).toBe('1.2750');
  });
});

describe('purchase invoice tolerances', () => {
  it('price 2% and qty 0% (owner decisions #2, #8), the values the three-way match uses', () => {
    expect(PI_PRICE_TOLERANCE_PCT.toNumber()).toBe(2);
    expect(PI_QTY_TOLERANCE_PCT.toNumber()).toBe(0);
    expect(MATCH_PRICE_TOLERANCE_PCT).toBe(2);
    expect(MATCH_QTY_TOLERANCE_PCT).toBe(0);
  });
});
