import { describe, expect, it } from 'vitest';
import { statusEffect, taxFormOf, taxPayload, taxStatusErrors, withStatus } from './tax-status';

const EMPTY = taxFormOf(null);
const stored = { taxStatus: 'PKP', pkpSince: '2026-01-01T00:00:00.000Z', pkpUntil: null, defaultVatPct: '11.00', sharedVatCreditPct: '60.00', deliveryAccrualFrom: '2026-01-01T00:00:00.000Z' } as const;

describe('taxPayload', () => {
  it('sends only what differs from the stored values, so other fields keep theirs', () => {
    expect(taxPayload(taxFormOf(stored), stored)).toEqual({});
    expect(taxPayload(EMPTY, null)).toEqual({});
    expect(taxPayload({ ...taxFormOf(stored), defaultVatPct: '12' }, stored)).toEqual({ defaultVatPct: 12 });
    expect(taxPayload({ ...taxFormOf(stored), sharedVatCreditPct: '' }, stored)).toEqual({ sharedVatCreditPct: null });
  });
});

describe('withStatus', () => {
  it('proposes 11% and, for a Super Admin, the first day of this month as accrual start', () => {
    expect(withStatus(EMPTY, 'PKP', '2027-03-15', true)).toMatchObject({ taxStatus: 'PKP', defaultVatPct: '11', deliveryAccrualFrom: '2027-03-01' });
    expect(withStatus(EMPTY, 'PKP', '2027-03-15', false).deliveryAccrualFrom).toBe('');
    expect(withStatus(taxFormOf(stored), 'PKP', '2027-03-15', true)).toMatchObject({ defaultVatPct: '11', deliveryAccrualFrom: '2026-01-01' });
  });
});

describe('taxStatusErrors', () => {
  it('needs a status only where it is required, and for PKP its start and rate', () => {
    expect(taxStatusErrors(EMPTY, false)).toEqual({});
    expect(taxStatusErrors(EMPTY, true)).toEqual({ taxStatus: 'statusRequired' });
    expect(taxStatusErrors({ ...EMPTY, taxStatus: 'NON_PKP' }, true)).toEqual({});
    expect(taxStatusErrors({ ...EMPTY, taxStatus: 'PKP' }, true)).toEqual({ pkpSince: 'sinceRequired', defaultVatPct: 'rateInvalid' });
    expect(taxStatusErrors({ ...taxFormOf(stored), taxStatus: 'NON_PKP', pkpUntil: '2025-12-31', deliveryAccrualFrom: '2026-02-02' }, false))
      .toEqual({ pkpUntil: 'untilBeforeSince', deliveryAccrualFrom: 'accrualFirstDay' });
  });
});

describe('statusEffect', () => {
  it('names what changes and from which day, and nothing when only a rate changes', () => {
    expect(statusEffect({ ...taxFormOf(stored), defaultVatPct: '12' }, stored)).toBeNull();
    expect(statusEffect(taxFormOf(stored), null)).toEqual({ effect: 'pkp', day: '2026-01-01' });
    expect(statusEffect({ ...taxFormOf(stored), taxStatus: 'NON_PKP', pkpUntil: '2026-06-30' }, stored)).toEqual({ effect: 'nonPkpAfter', day: '2026-06-30' });
    expect(statusEffect({ ...EMPTY, taxStatus: 'NON_PKP' }, null)).toEqual({ effect: 'nonPkpAll', day: '' });
  });
});
