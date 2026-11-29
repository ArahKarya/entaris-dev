import { describe, expect, it } from 'vitest';
import { defaultItem, type InvoiceItem } from './invoice-item';
import { linePayloadAccount, linesMissingAccount, lineKind, planLandedCost } from './invoice-line-accounts';

const line = (over: Partial<InvoiceItem>): InvoiceItem => ({ ...defaultItem('material'), ...over });
const stt = (over: Partial<InvoiceItem>): InvoiceItem => line({ inventoryItemId: 'gabah', goodsReceiptItemId: `gri-${over.rate}`, ...over });
const service = (over: Partial<InvoiceItem>): InvoiceItem => ({ ...defaultItem('service'), itemName: 'Jasa', ...over });

describe('lineKind (mirror of purchaseLineKind, E5-R10)', () => {
  it('classifies STT, inventory, landed and account lines; landed only counts with STT lines', () => {
    expect(lineKind(stt({ rate: 1 }), true)).toBe('receipt');
    expect(lineKind(line({ inventoryItemId: 'gabah' }), false)).toBe('inventory');
    expect(lineKind(service({ isLandedCost: true }), true)).toBe('landed');
    expect(lineKind(service({ isLandedCost: true }), false)).toBe('account');
    expect(lineKind(service({}), true)).toBe('account');
  });
});

describe('planLandedCost', () => {
  it('gabah 50 jt + karung DPP 10 jt + angkut 3 jt landed: karung gets 500 rb, as on the server', () => {
    const items = [
      stt({ timbanganDiterima: 10_000, rate: 5000 }),
      stt({ timbanganDiterima: 1000, rate: 10_000, taxPct: 11 }),
      service({ rate: 3_000_000, isLandedCost: true }),
    ];
    const plan = planLandedCost(items, 0);
    expect(plan.kinds).toEqual(['receipt', 'receipt', 'landed']);
    expect(plan.pool).toBe(3_000_000);
    expect(plan.shares).toEqual([2_500_000, 500_000, null]);
    expect(plan.unspreadable).toBe(false);
  });

  it('a service line that is not landed cost is not spread: gabah keeps its own value', () => {
    const plan = planLandedCost([stt({ timbanganDiterima: 10_000, rate: 10_000 }), service({ rate: 5_000_000, accountId: 'acc-6' })], 0);
    expect(plan.pool).toBe(0);
    expect(plan.shares).toEqual([0, null]);
  });

  it('with STT lines biayaLain is landed cost; without them it needs its own account', () => {
    const withStt = planLandedCost([stt({ timbanganDiterima: 100, rate: 1000 })], 25_000);
    expect(withStt.pool).toBe(25_000);
    expect(withStt.shares).toEqual([25_000]);
    expect(withStt.biayaLainNeedsAccount).toBe(false);
    const without = planLandedCost([service({ rate: 1000, accountId: 'acc-6' })], 25_000);
    expect(without.pool).toBe(0);
    expect(without.biayaLainNeedsAccount).toBe(true);
  });

  it('flags a pool the STT lines have no DPP for', () => {
    expect(planLandedCost([stt({ timbanganDiterima: 100, rate: 0 }), service({ rate: 1000, isLandedCost: true })], 0).unspreadable).toBe(true);
  });
});

describe('linesMissingAccount / linePayloadAccount', () => {
  const allowed = new Set(['acc-6']);

  it('lists account lines without an allowed account; landed and STT lines need none', () => {
    const items = [stt({ rate: 1 }), service({ itemName: 'A', accountId: 'acc-6' }), service({ itemName: 'B' }), service({ itemName: 'C', accountId: 'acc-1-4' }), service({ itemName: 'D', isLandedCost: true })];
    const { kinds } = planLandedCost(items, 0);
    expect(linesMissingAccount(items, kinds, allowed).map((i) => i.itemName)).toEqual(['B', 'C']);
    // While the list loads any picked account counts.
    expect(linesMissingAccount(items, kinds, null).map((i) => i.itemName)).toEqual(['B']);
  });

  it('sends the account only on account lines and the mark only on landed ones', () => {
    expect(linePayloadAccount(service({ accountId: 'acc-6' }), 'account')).toEqual({ accountId: 'acc-6', isLandedCost: false });
    expect(linePayloadAccount(service({ accountId: 'acc-6', isLandedCost: true }), 'landed')).toEqual({ accountId: null, isLandedCost: true });
    expect(linePayloadAccount(stt({ rate: 1, accountId: 'acc-6' }), 'receipt')).toEqual({ accountId: null, isLandedCost: false });
  });
});
