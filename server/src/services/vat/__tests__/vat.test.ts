import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { BusinessError } from '../../../utils/errors';
import { freeGoodsVat } from '../freeGoodsVat';
import { purchaseLineCost, purchaseLineCostSql, splitInputVat } from '../inputVat';
import { resolveLineVat, type LineVatInput } from '../lineRate';
import { regimeOf, vatRegimeOn, type VatRegime } from '../regime';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    if (e instanceof BusinessError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

const settings = (over: Record<string, unknown> = {}) => ({
  taxStatus: 'PKP', pkpSince: new Date('2026-03-01T00:00:00Z'), pkpUntil: null, defaultVatPct: new Decimal(11), sharedVatCreditPct: null, ...over,
});
const dbWith = (row: unknown, items: Array<{ id: string; vatStatus: string | null }> = []) => ({
  companySettings: { findFirst: async () => row },
  inventoryItem: { findMany: async () => items },
}) as never;

describe('vatRegimeOn', () => {
  it('is PKP from the PKP date, Non PKP before it', async () => {
    const db = dbWith(settings());
    expect(await vatRegimeOn(db, '2026-02-28')).toBe('NON_PKP');
    expect(await vatRegimeOn(db, '2026-03-01')).toBe('PKP');
    expect(await vatRegimeOn(db, '2030-01-01')).toBe('PKP');
  });

  it('keeps the PKP days of a company that stopped being PKP', () => {
    const stopped = { taxStatus: 'NON_PKP' as const, pkpSince: '2025-01-01', pkpUntil: '2025-12-31' };
    expect(['2024-12-31', '2025-01-01', '2025-12-31', '2026-01-01'].map((d) => regimeOf(stopped, d))).toEqual(['NON_PKP', 'PKP', 'PKP', 'NON_PKP']);
    expect(regimeOf({ ...stopped, pkpUntil: null }, '2025-06-01')).toBe('NON_PKP');
  });

  it('is UNSET without a status and without a settings row', async () => {
    expect(await vatRegimeOn(dbWith(settings({ taxStatus: null })), '2026-06-01')).toBe('UNSET');
    expect(await vatRegimeOn(dbWith(null), '2026-06-01')).toBe('UNSET');
  });
});

describe('resolveLineVat', () => {
  const base: LineVatInput = { itemStatus: 'TAXABLE', regime: 'PKP', defaultPct: 11 };
  const pct = (over: Partial<LineVatInput>) => resolveLineVat({ ...base, ...over }).pct.toNumber();

  it('takes the sent rate, then the source line, then the item status, then 0', () => {
    expect(pct({ sentPct: 5, sourcePct: 12 })).toBe(5);
    expect(pct({ sentPct: 0, sourcePct: 12 })).toBe(0);
    expect(pct({ sourcePct: 12 })).toBe(12);
    expect(pct({ sentPct: null, sourcePct: 0 })).toBe(0);
    expect(pct({})).toBe(11);
    expect(pct({ itemStatus: 'EXEMPT' })).toBe(0);
    expect(pct({ itemStatus: null })).toBe(0);
    expect(pct({ itemStatus: null, sentPct: 11 })).toBe(11);
    expect(resolveLineVat(base).status).toBe('TAXABLE');
  });

  it('refuses a rate on an item that is not taxable', () => {
    for (const itemStatus of ['EXEMPT', 'NOT_TAXABLE'] as const) {
      expect(codeOf(() => resolveLineVat({ ...base, itemStatus, sentPct: 11 }))).toBe('VAT_ITEM_NOT_TAXABLE');
      expect(codeOf(() => resolveLineVat({ ...base, itemStatus, sentPct: 0 }))).toBe('NO_ERROR');
    }
  });

  it('never refuses a rate nobody sent: the rate of the source line stays, the rate of the old order header gives way to the item', () => {
    const line = (over: Partial<LineVatInput>) => {
      const { pct: rate, status } = resolveLineVat({ ...base, ...over });
      return [rate.toNumber(), status];
    };
    for (const itemStatus of ['EXEMPT', 'NOT_TAXABLE'] as const) {
      expect(line({ itemStatus, headerPct: 11 })).toEqual([0, itemStatus]);
      expect(line({ itemStatus, sourcePct: 11, sourceStatus: 'TAXABLE', headerPct: 12 })).toEqual([11, 'TAXABLE']);
      // Stored before the item had a status: the rate stays, and the line does not claim to be exempt.
      expect(line({ itemStatus, sourcePct: 11 })).toEqual([11, null]);
      expect(line({ itemStatus, sourcePct: 0 })).toEqual([0, itemStatus]);
    }
    expect(line({ sourcePct: 0, sourceStatus: 'EXEMPT' })).toEqual([0, 'EXEMPT']);
    expect(line({ sentPct: 11, sourcePct: 0, sourceStatus: 'EXEMPT' })).toEqual([11, 'TAXABLE']);
  });

  it('an old order at 11% for the whole order: the exempt line gets 0, the taxable one 110.000', () => {
    const vat = (net: number, itemStatus: LineVatInput['itemStatus']) => resolveLineVat({ ...base, itemStatus, headerPct: 11 }).pct.times(net).div(100).toNumber();
    expect([vat(1_000_000, 'TAXABLE'), vat(500_000, 'EXEMPT')]).toEqual([110_000, 0]);
    expect(pct({ headerPct: 10 })).toBe(10);
    expect(pct({ headerPct: 0 })).toBe(0);
    expect(pct({ itemStatus: null, headerPct: 11 })).toBe(11);
    expect(pct({ regime: 'UNSET', itemStatus: 'EXEMPT', headerPct: 11 })).toBe(11);
    expect(pct({ regime: 'NON_PKP', headerPct: 11 })).toBe(0);
  });

  it('refuses a sent rate at a Non PKP company, and otherwise gives 0', () => {
    expect(codeOf(() => resolveLineVat({ ...base, regime: 'NON_PKP', sentPct: 11 }))).toBe('VAT_NOT_PKP');
    expect(pct({ regime: 'NON_PKP' })).toBe(0);
    expect(pct({ regime: 'NON_PKP', sourcePct: 11 })).toBe(0);
  });

  it('refuses a taxable item when no default rate is set, instead of guessing 0', () => {
    expect(codeOf(() => resolveLineVat({ ...base, defaultPct: null }))).toBe('VAT_DEFAULT_NOT_SET');
    expect(pct({ defaultPct: null, sentPct: 0 })).toBe(0);
  });

  it('UNSET keeps the rate as given, whatever the item status', () => {
    expect(pct({ regime: 'UNSET', sentPct: 11, itemStatus: 'EXEMPT' })).toBe(11);
    expect(pct({ regime: 'UNSET' })).toBe(0);
  });
});

describe('splitInputVat', () => {
  const split = (over: Partial<Parameters<typeof splitInputVat>[0]>) => {
    const { credited, inCost } = splitInputVat({ vat: '110000', treatment: 'CREDITABLE', sharePct: null, regime: 'PKP', ...over });
    return [credited.toFixed(2), inCost.toFixed(2)];
  };

  it('splits by treatment at a PKP company', () => {
    expect(split({})).toEqual(['110000.00', '0.00']);
    expect(split({ treatment: 'NON_CREDITABLE' })).toEqual(['0.00', '110000.00']);
    expect(split({ treatment: 'SHARED', sharePct: 60 })).toEqual(['66000.00', '44000.00']);
    // round2 half up on the credited part, cost takes the rest.
    expect(split({ treatment: 'SHARED', sharePct: 50, vat: '0.01' })).toEqual(['0.01', '0.00']);
    expect(split({ treatment: 'SHARED', sharePct: '33.33', vat: '100.10' })).toEqual(['33.36', '66.74']);
  });

  it('keeps all VAT in cost at a Non PKP company and while the status is empty', () => {
    for (const regime of ['NON_PKP', 'UNSET'] as VatRegime[]) {
      expect(split({ regime })).toEqual(['0.00', '110000.00']);
      expect(split({ regime, treatment: null })).toEqual(['0.00', '110000.00']);
    }
  });

  it('refuses a missing choice and a missing share, but not on a line without VAT', () => {
    expect(codeOf(() => split({ treatment: null }))).toBe('VAT_TREATMENT_REQUIRED');
    expect(codeOf(() => split({ treatment: 'SHARED' }))).toBe('VAT_SHARE_NOT_SET');
    expect(split({ treatment: null, vat: 0 })).toEqual(['0.00', '0.00']);
  });
});

describe('purchaseLineCost', () => {
  it('is the amount without the credited VAT, the same in SQL', () => {
    expect(purchaseLineCost({ amount: '1110000', vatCredited: '66000' }).toFixed(2)).toBe('1044000.00');
    expect(purchaseLineCost({ amount: '1110000', vatCredited: 0 }).toFixed(2)).toBe('1110000.00');
    expect(purchaseLineCostSql('pii').sql).toBe('(pii.amount - pii.vat_credited)');
    expect(() => purchaseLineCostSql('x; DROP')).toThrow();
  });
});

describe('freeGoodsVat', () => {
  const lines = [
    { deliveryOrderItemId: 'l1', inventoryItemId: 'taxable', cost: '200000' },
    { deliveryOrderItemId: 'l2', inventoryItemId: 'exempt', cost: '50000' },
    { deliveryOrderItemId: 'l3', inventoryItemId: 'unknown', cost: '50000' },
    { deliveryOrderItemId: 'l4', inventoryItemId: null, cost: '0' },
  ];
  const items = [{ id: 'taxable', vatStatus: 'TAXABLE' }, { id: 'exempt', vatStatus: 'EXEMPT' }, { id: 'unknown', vatStatus: null }];
  const vatOf = async (row: unknown, day = '2026-06-01') => (await freeGoodsVat(dbWith(row, items), { day, lines })).map((l) => l.vat.toFixed(2));

  it('is rate x cost for a taxable item at a PKP company', async () => {
    expect(await vatOf(settings())).toEqual(['22000.00', '0.00', '0.00', '0.00']);
    const [first] = await freeGoodsVat(dbWith(settings(), items), { day: '2026-06-01', lines });
    expect([first.status, first.base.toFixed(2), first.pct.toFixed(2)]).toEqual(['TAXABLE', '200000.00', '11.00']);
  });

  it('is 0 when the company is not PKP on that day or has no status', async () => {
    const none = ['0.00', '0.00', '0.00', '0.00'];
    expect(await vatOf(settings({ taxStatus: 'NON_PKP', pkpSince: null }))).toEqual(none);
    expect(await vatOf(settings({ taxStatus: null }))).toEqual(none);
    expect(await vatOf(settings(), '2026-02-28')).toEqual(none);
  });
});
