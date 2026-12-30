import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  disposalTaxWarnings, landOrBuildingOf, DISPOSAL_FINAL_TAX, DISPOSAL_FINAL_TAX_UNKNOWN, DISPOSAL_VAT_PKP, DISPOSAL_VAT_UNSET,
} from '../disposalWarnings';

const warnings = (regime: 'PKP' | 'NON_PKP' | 'UNSET', landOrBuilding: boolean | null, proceeds = 1) =>
  disposalTaxWarnings({ proceeds: new Decimal(proceeds), regime, landOrBuilding });

describe('disposalTaxWarnings', () => {
  it.each([
    ['PKP', false, [DISPOSAL_VAT_PKP]],
    ['PKP', true, [DISPOSAL_VAT_PKP, DISPOSAL_FINAL_TAX]],
    ['NON_PKP', false, []],
    ['NON_PKP', true, [DISPOSAL_FINAL_TAX]],
    ['NON_PKP', null, [DISPOSAL_FINAL_TAX_UNKNOWN]],
    ['UNSET', false, [DISPOSAL_VAT_UNSET]],
  ] as const)('%s, land or building %s', (regime, land, expected) => {
    expect(warnings(regime, land)).toEqual(expected);
  });

  it('nothing is sold without proceeds', () => {
    expect(warnings('PKP', true, 0)).toEqual([]);
  });

  it('the VAT text names Article 16D and the manual journal, the tax text the rate', () => {
    expect(DISPOSAL_VAT_PKP).toMatch(/PKP.*Pasal 16D.*Dr akun hasil pelepasan, Cr PPN Keluaran/);
    expect(DISPOSAL_FINAL_TAX).toContain('PPh final 2,5%');
  });
});

describe('landOrBuildingOf', () => {
  it('the tick wins over the account; without a tick 1.6.1 and 1.6.2 are yes, any other account not known', () => {
    const of = (isLandOrBuilding: boolean | null, assetAccountNumber: string) => landOrBuildingOf({ isLandOrBuilding, assetAccountNumber });
    expect([of(false, '1.6.1'), of(true, '1.6.4'), of(null, '1.6.1'), of(null, '1.6.2.1'), of(null, '1.6.10'), of(null, '1.6.4')])
      .toEqual([false, true, true, true, null, null]);
  });
});
