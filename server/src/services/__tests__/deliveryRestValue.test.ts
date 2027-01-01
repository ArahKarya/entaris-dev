import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { buildDeliveryRestComparison, type DeliveryRestBefore } from '../deliveryRestRequest';
import { restValue } from '../deliveryRestRules';

const line = (net: number, vat: number) => ({ netAmount: new Decimal(net), vatAmount: new Decimal(vat) });

describe('restValue (D2: one figure for the Approvals screen and the AIRA summary)', () => {
  it('adds the value of the rest and its VAT', () => {
    const value = restValue([line(3_000_000, 330_000), line(600_000, 66_000)]);
    expect([value.net, value.vat, value.total].map((v) => v.toFixed(2))).toEqual(['3600000.00', '396000.00', '3996000.00']);
    expect(restValue([]).total.toFixed(2)).toBe('0.00');
  });
});

describe('buildDeliveryRestComparison', () => {
  const before: DeliveryRestBefore = {
    kind: 'DeliveryOrderCloseRemainder', action: 'close', doNumber: 'SJ-1', customerName: 'PT Uji', closeKind: 'SHORT', vat: '0.00',
    net: '3600000.00', restVat: '396000.00', total: '3996000.00', lines: [{ itemName: 'Beras', unit: 'kg', quantity: '40' }], closedDay: null,
  };
  const rows = (b: DeliveryRestBefore, lang: 'en' | null = null) =>
    Object.fromEntries(buildDeliveryRestComparison(b, { reason: 'kurang diterima' }, lang).sections[0]!.rows.map((r) => [r.label, r.after]));

  it('a closing shows the value of the rest, its VAT and both together', () => {
    expect(rows(before)).toMatchObject({ 'Nilai sisa': 3_600_000, 'PPN sisa': 396_000, 'Nilai sisa + PPN': 3_996_000, 'PPN sisa tidak ditagih': 0 });
    expect(buildDeliveryRestComparison(before, {}).amountLabel).toBe('Nilai sisa + PPN yang ditutup');
  });
  it('a request stored before these rows keeps the rows it had', () => {
    const { net: _n, restVat: _v, total: _t, ...old } = before;
    expect(Object.keys(rows(old))).not.toContain('Nilai sisa + PPN');
  });
});
