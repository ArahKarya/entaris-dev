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
  it('proposes 11% and leaves the accrual start as it is stored', () => {
    expect(withStatus(EMPTY, 'PKP')).toEqual({ ...EMPTY, taxStatus: 'PKP', defaultVatPct: '11' });
    expect(withStatus({ ...taxFormOf(stored), defaultVatPct: '12' }, 'PKP')).toMatchObject({ defaultVatPct: '12', deliveryAccrualFrom: '2026-01-01' });
  });

  it('a PKP start alone means nothing at a Non PKP company: it ends yesterday, or goes when it has not begun (screen check L4)', () => {
    expect(withStatus(taxFormOf(stored), 'NON_PKP', '2027-01-01')).toMatchObject({ taxStatus: 'NON_PKP', pkpSince: '2026-01-01', pkpUntil: '2026-12-31' });
    expect(withStatus(taxFormOf(stored), 'NON_PKP', '2026-01-01')).toMatchObject({ taxStatus: 'NON_PKP', pkpSince: '', pkpUntil: '' });
    expect(withStatus({ ...taxFormOf(stored), pkpUntil: '2026-06-30' }, 'NON_PKP', '2027-01-01')).toMatchObject({ pkpSince: '2026-01-01', pkpUntil: '2026-06-30' });
    expect(withStatus(EMPTY, 'NON_PKP', '2027-01-01')).toEqual({ ...EMPTY, taxStatus: 'NON_PKP' });
    // The wizard has no PKP period fields: the dates go.
    expect(withStatus(taxFormOf(stored), 'NON_PKP', '2027-01-01', { keepsPkpPeriod: false })).toMatchObject({ pkpSince: '', pkpUntil: '' });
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
    expect(taxStatusErrors({ ...EMPTY, taxStatus: 'NON_PKP', pkpUntil: '2025-12-31' }, false)).toEqual({ pkpUntil: 'untilBeforeSince' });
    expect(taxStatusErrors({ ...EMPTY, taxStatus: 'NON_PKP', pkpSince: '2026-01-01' }, false)).toEqual({ pkpUntil: 'untilRequired' });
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
