import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { translateMessage } from '../../../i18n/translateMessage';
import { disposalLines, neverChargedMessage } from '../fixedAssetDisposal';
import { DEPRECIATION_MAY_BE_IN_OPENING, DEPRECIATION_PERIOD_CLOSED, type SkippedDepreciation } from '../fixedAssetPosting';

const accounts = { asset: 'mesin', accumulated: 'akumulasi', proceeds: 'kas' as string | null, gainLoss: '8.6' };
const lines = (cost: number, accumulated: number, proceeds: number, over: Partial<typeof accounts> = {}) => {
  const d = (n: number) => new Decimal(n);
  return disposalLines(
    { cost: d(cost), accumulated: d(accumulated), proceeds: d(proceeds), gainLoss: d(proceeds).minus(d(cost).minus(accumulated)) },
    { ...accounts, ...over },
  ).map((l) => [l.accountId, l.debit.toNumber(), l.credit.toNumber()]);
};

describe('disposalLines', () => {
  it('a gain is credited, a loss debited, and the journal balances', () => {
    expect(lines(100, 60, 50)).toEqual([['kas', 50, 0], ['akumulasi', 60, 0], ['mesin', 0, 100], ['8.6', 0, 10]]);
    expect(lines(100, 60, 30)).toEqual([['kas', 30, 0], ['akumulasi', 60, 0], ['mesin', 0, 100], ['8.6', 10, 0]]);
    for (const [cost, accum, proceeds] of [[100, 60, 50], [100.01, 33.33, 0], [100, 0, 250.5]]) {
      const rows = lines(cost, accum, proceeds);
      const net = rows.reduce((s, r) => s.plus(r[1] as number).minus(r[2] as number), new Decimal(0));
      expect(net.toNumber()).toBe(0);
    }
  });

  it('leaves out lines of 0: scrapped, sold at book value, fully depreciated, never depreciated', () => {
    expect(lines(100, 60, 0, { proceeds: null })).toEqual([['akumulasi', 60, 0], ['mesin', 0, 100], ['8.6', 40, 0]]);
    expect(lines(100, 60, 40)).toEqual([['kas', 40, 0], ['akumulasi', 60, 0], ['mesin', 0, 100]]);
    expect(lines(100, 100, 0)).toEqual([['akumulasi', 100, 0], ['mesin', 0, 100]]);
    expect(lines(100, 0, 0)).toEqual([['mesin', 0, 100], ['8.6', 100, 0]]);
  });
});

describe('neverChargedMessage', () => {
  const skipped = (month: string, code = DEPRECIATION_PERIOD_CLOSED): SkippedDepreciation => ({
    entryId: month, assetId: 'a', assetNumber: 'FA-1', assetName: 'Mesin', category: 'Mesin',
    periodDate: new Date(`${month}-01T00:00:00.000Z`), amount: new Prisma.Decimal('1200000.5'), code, message: '',
  });

  it('is null without such months, and names the months and their total otherwise', () => {
    expect(neverChargedMessage({ neverCharged: [] })).toBeNull();
    const text = neverChargedMessage({ neverCharged: [skipped('2440-05'), skipped('2440-04')] })!;
    expect(text).toContain('2 bulan penyusutan (2440-04, 2440-05)');
    expect(text).toContain('Rp 2.400.001 ');
    expect(text).not.toContain('cut-over');
    expect(translateMessage(text, 'en')).toMatch(/^2 months of depreciation \(2440-04, 2440-05\) were never charged, so Rp 2\.400\.001 goes/);
  });

  it('warns that months before the cut-over may be in the opening balance, and shortens a long list', () => {
    const months = Array.from({ length: 14 }, (_, i) => `24${39 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`);
    const text = neverChargedMessage({ neverCharged: months.map((m) => skipped(m, DEPRECIATION_MAY_BE_IN_OPENING)) })!;
    expect(text).toContain('2439-12 (+2)');
    expect(text).toContain('mungkin sudah ada di saldo awal');
    expect(translateMessage(text, 'en')).toContain('may already be in the opening balance');
  });
});
