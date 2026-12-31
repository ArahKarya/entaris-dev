import { describe, expect, it } from 'vitest';
import { regimeChanges } from '../companyTaxChange';

const status = (taxStatus: 'PKP' | 'NON_PKP' | null, pkpSince: string | null = null, pkpUntil: string | null = null) => ({ taxStatus, pkpSince, pkpUntil });

describe('regimeChanges', () => {
  it('is empty when no day changes its status', () => {
    expect(regimeChanges(status('PKP', '2026-01-01'), status('PKP', '2026-01-01'))).toEqual([]);
    expect(regimeChanges(status(null), status(null))).toEqual([]);
  });

  it('names only the days between the old and the new start date', () => {
    expect(regimeChanges(status('PKP', '2026-01-01'), status('PKP', '2026-04-01')))
      .toEqual([{ from: '2026-01-01', to: '2026-04-01', before: 'PKP', after: 'NON_PKP' }]);
  });

  it('starts the day after the last PKP day when a company stops', () => {
    expect(regimeChanges(status('PKP', '2026-01-01'), status('NON_PKP', '2026-01-01', '2026-06-30')))
      .toEqual([{ from: '2026-07-01', to: null, before: 'PKP', after: 'NON_PKP' }]);
  });

  it('covers every day when a first status is filled in', () => {
    expect(regimeChanges(status(null), status('PKP', '2026-01-01'))).toEqual([
      { from: null, to: '2026-01-01', before: 'UNSET', after: 'NON_PKP' },
      { from: '2026-01-01', to: null, before: 'UNSET', after: 'PKP' },
    ]);
  });
});
