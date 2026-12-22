import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { profitByMonth, ratiosOf, type RatioInput } from '../dashboardFinance';

const JT = 1_000_000;
const input = (v: Record<keyof RatioInput, number>): RatioInput =>
  Object.fromEntries(Object.entries(v).map(([k, n]) => [k, new Prisma.Decimal(n)])) as unknown as RatioInput;
const asNumbers = (r: ReturnType<typeof ratiosOf>) =>
  ({ currentRatio: r.currentRatio.toNumber(), debtToEquity: r.debtToEquity.toNumber(), debtToAsset: r.debtToAsset.toNumber() });

describe('ratiosOf (E2-R23)', () => {
  it('current assets 600 jt, fixed 1,4 M, current liabilities 400 jt -> current ratio 1,5', () => {
    const r = ratiosOf(input({ currentAssets: 600 * JT, currentLiabilities: 400 * JT, totalAssets: 2000 * JT, totalLiabilities: 400 * JT, totalEquity: 1600 * JT }));
    expect(asNumbers(r)).toEqual({ currentRatio: 1.5, debtToEquity: 0.25, debtToAsset: 0.2 });
  });

  it('rounds half up to 2 decimals', () => {
    const r = ratiosOf(input({ currentAssets: 2, currentLiabilities: 3, totalAssets: 8, totalLiabilities: 1, totalEquity: 3 }));
    expect(asNumbers(r)).toEqual({ currentRatio: 0.67, debtToEquity: 0.33, debtToAsset: 0.13 });
  });

  it('gives 0 over a zero or negative denominator (the legacy rule), and keeps a negative numerator', () => {
    const r = ratiosOf(input({ currentAssets: -100, currentLiabilities: 0, totalAssets: 0, totalLiabilities: 50, totalEquity: -10 }));
    expect(asNumbers(r)).toEqual({ currentRatio: 0, debtToEquity: 0, debtToAsset: 0 });
    expect(ratiosOf(input({ currentAssets: -100, currentLiabilities: 50, totalAssets: 1, totalLiabilities: 1, totalEquity: 1 })).currentRatio.toNumber()).toBe(-2);
  });
});

describe('profitByMonth', () => {
  it('reads the months one after another, so a long range holds one connection at a time', async () => {
    let inFlight = 0;
    let most = 0;
    let calls = 0;
    const db = {
      account: { findMany: async () => [{ id: 'rev', name: 'Penjualan', accountNumber: '4.1', rootType: 'REVENUE' }] },
      $queryRaw: async () => {
        calls += 1;
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return [{ accountId: 'rev', rootType: 'REVENUE', debit: '0', credit: '10' }];
      },
    } as unknown as Prisma.TransactionClient;
    // The dashboard's "Seluruh Periode" preset: 2020-01-01 to 31 Dec of next year (96 months).
    const months = await profitByMonth(db, { startDay: '2020-01-01', endDay: '2027-12-31' });
    expect(months).toHaveLength(96);
    expect(calls).toBe(96);
    expect(most).toBe(1);
    expect(months[0]).toMatchObject({ key: '2020-01' });
    expect(months[95]!.revenue.toNumber()).toBe(10);
  });
});
