import { describe, expect, it } from 'vitest';
import { translateMessage } from '../../../i18n/translateMessage';
import { importIssueMessage, remainingMonthsOf } from '../fixedAssetImport';

describe('importIssueMessage', () => {
  const body = { assets: [{ name: 'Mesin (A)' }, { name: ' ' }, null] };
  const message = 'Harga perolehan harus lebih dari 0.';

  it.each([
    [['assets', 0, 'acquisitionCost'], `Aset ke-1 (Mesin (A)) kolom acquisitionCost: ${message}`, 'Asset 1 (Mesin (A)) column acquisitionCost: Acquisition cost must be greater than 0.'],
    [['assets', 1, 'acquisitionCost'], `Aset ke-2 (-) kolom acquisitionCost: ${message}`, 'Asset 2 (-) column acquisitionCost: Acquisition cost must be greater than 0.'],
    [['assets', 2], `Aset ke-3 (-): ${message}`, 'Asset 3 (-): Acquisition cost must be greater than 0.'],
    [['assets'], message, 'Acquisition cost must be greater than 0.'],
    [['acquisitionSource'], message, 'Acquisition cost must be greater than 0.'],
  ])('%j', (path, id, en) => {
    expect(importIssueMessage({ path, message }, body)).toBe(id);
    expect(translateMessage(id, 'en')).toBe(en);
  });
});

describe('remainingMonthsOf', () => {
  const JT = 1_000_000;
  const truck = { acquisitionCost: 240 * JT, salvageValue: 0, usefulLifeMonths: 96 };
  it.each([
    ['16 months charged', truck, 40 * JT, 80],
    ['17 months charged', truck, 42.5 * JT, 79],
    ['nothing charged yet', truck, 0, 96],
    ['no whole number of months', truck, 41 * JT, null],
    ['1 rupiah per month of rounding', { acquisitionCost: 100 * JT, salvageValue: 0, usefulLifeMonths: 48 }, 10 * 2_083_333, 38],
    ['more than the rounding', { acquisitionCost: 100 * JT, salvageValue: 0, usefulLifeMonths: 48 }, 10 * 2_083_333 - 100, null],
    ['the residual value is not depreciated', { acquisitionCost: 110 * JT, salvageValue: 10 * JT, usefulLifeMonths: 50 }, 20 * JT, 40],
    ['fully depreciated', truck, 240 * JT, 0],
    ['no useful life', { ...truck, usefulLifeMonths: undefined }, 40 * JT, null],
    ['a monthly amount below the tolerance is never guessed', { acquisitionCost: 100, salvageValue: 0, usefulLifeMonths: 100 }, 10.5, null],
  ] as const)('%s', (_name, row, accumulated, months) => {
    expect(remainingMonthsOf(row, accumulated)).toBe(months);
  });
});
