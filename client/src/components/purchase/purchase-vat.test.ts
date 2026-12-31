import { describe, expect, it } from 'vitest';
import { creditedVat, firstWithoutTreatment, itemVatPct, orderReceiptPrice, purchaseVatOn, regimeOn, storedVatTotals, treatmentPayload, vatTotals } from './purchase-vat';

const PKP = { taxStatus: 'PKP', pkpSince: '2026-07-01T00:00:00.000Z', sharedVatCreditPct: '60', defaultVatPct: '11' } as const;

describe('regimeOn', () => {
  it('follows the document date, not today', () => {
    expect(regimeOn(PKP, '2026-06-30')).toBe('NON_PKP');
    expect(regimeOn(PKP, '2026-07-01')).toBe('PKP');
  });
  it('keeps the PKP days of a company that stopped being PKP', () => {
    const stopped = { taxStatus: 'NON_PKP', pkpSince: '2025-01-01', pkpUntil: '2026-06-30' } as const;
    expect(regimeOn(stopped, '2026-06-30')).toBe('PKP');
    expect(regimeOn(stopped, '2026-07-01')).toBe('NON_PKP');
  });
  it('is unset until the company answers', () => {
    expect(regimeOn(null, '2026-07-01')).toBe('UNSET');
    expect(regimeOn({ taxStatus: null }, '2026-07-01')).toBe('UNSET');
  });
});

describe('the split of a line', () => {
  const vat = purchaseVatOn(PKP, '2026-08-01');
  it('credits all, nothing or the shared part, to the cent', () => {
    expect(creditedVat({ ppn: 1_100_000, vatTreatment: 'CREDITABLE' }, vat)).toBe(1_100_000);
    expect(creditedVat({ ppn: 1_100_000, vatTreatment: 'NON_CREDITABLE' }, vat)).toBe(0);
    expect(creditedVat({ ppn: 1_100_000, vatTreatment: 'SHARED' }, vat)).toBe(660_000);
    expect(creditedVat({ ppn: 33.33, vatTreatment: 'SHARED' }, { regime: 'PKP', sharedPct: 50 })).toBe(16.67);
  });
  it('adds up: credited plus cost is the VAT of the document', () => {
    const lines = [{ ppn: 1_100_000, vatTreatment: 'CREDITABLE' as const }, { ppn: 33.33, vatTreatment: 'SHARED' as const }];
    const totals = vatTotals(lines, vat)!;
    expect(totals.credited + totals.inCost).toBeCloseTo(1_100_033.33, 2);
  });
  it('names the first line without its choice, and has no totals until then', () => {
    const lines = [{ ppn: 0 }, { ppn: 100, vatTreatment: 'CREDITABLE' as const }, { ppn: 100 }];
    expect(firstWithoutTreatment('PKP', lines)).toBe(2);
    expect(vatTotals(lines, vat)).toBeNull();
    expect(firstWithoutTreatment('NON_PKP', lines)).toBe(-1);
    expect(vatTotals(lines, { regime: 'NON_PKP', sharedPct: null })).toEqual({ credited: 0, inCost: 200 });
  });
  it('does not send a choice the date or a zero rate no longer allows', () => {
    expect(treatmentPayload('PKP', { ppn: 100, vatTreatment: 'SHARED' })).toBe('SHARED');
    expect(treatmentPayload('PKP', { ppn: 0, vatTreatment: 'SHARED' })).toBeNull();
    expect(treatmentPayload('NON_PKP', { ppn: 100, vatTreatment: 'CREDITABLE' })).toBeNull();
    expect(treatmentPayload('UNSET', { ppn: 100, vatTreatment: 'CREDITABLE' })).toBeNull();
  });
});

describe('orderReceiptPrice', () => {
  it.each([
    ['NON_CREDITABLE', 'PKP', 6_327], ['CREDITABLE', 'PKP', 5_700], ['SHARED', 'PKP', 5_950.8],
    ['CREDITABLE', 'NON_PKP', 6_327], [null, 'NON_PKP', 5_700], ['NON_CREDITABLE', 'UNSET', 5_700],
  ] as const)('prices the receipt as the server does: %s, %s', (vatTreatment, regime, expected) => {
    expect(orderReceiptPrice(5_700, { taxPct: '11', vatTreatment, vatSharePct: '60' }, regime)).toBe(expected);
  });
});

describe('itemVatPct', () => {
  it('starts from the status of the item, and leaves the rate alone without one', () => {
    const vat = purchaseVatOn(PKP, '2026-08-01');
    expect(itemVatPct('TAXABLE', vat)).toBe(11);
    expect(itemVatPct('EXEMPT', vat)).toBe(0);
    expect(itemVatPct(null, vat)).toBeUndefined();
    expect(itemVatPct('TAXABLE', purchaseVatOn({ ...PKP, taxStatus: null }, '2026-08-01'))).toBeUndefined();
  });
});

describe('storedVatTotals', () => {
  it('sums the stored split and ignores lines from before it', () => {
    expect(storedVatTotals([{ vatAmount: '110.00', vatCredited: '66.00' }, { vatAmount: null, vatCredited: '0' }])).toEqual({ credited: 66, inCost: 44 });
    expect(storedVatTotals([{ vatAmount: null }, { vatAmount: '0.00' }])).toBeNull();
  });
});
