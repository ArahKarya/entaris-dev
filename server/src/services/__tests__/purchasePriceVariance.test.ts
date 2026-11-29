import { describe, it, expect, vi, beforeEach } from 'vitest';
import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { revaluationSplit } from '../inventory/inventoryValueMath';

const mocks = vi.hoisted(() => ({
  lockInventoryRows: vi.fn(),
  postRevaluation: vi.fn(),
  mappedAccount: vi.fn(),
}));
vi.mock('../inventory/stockLocks', () => ({ lockInventoryRows: mocks.lockInventoryRows }));
vi.mock('../inventory/inventoryLedger', () => ({ postRevaluation: mocks.postRevaluation }));
vi.mock('../systemAccounts', () => ({ mappedAccount: mocks.mappedAccount }));

import { postPurchaseVarianceInTx, purchaseVarianceAccount, splitPriceVariance } from '../purchasePriceVariance';

const num = (d: Decimal) => d.toNumber();
const split = (lines: { delta: Decimal.Value; qtyBasis: Decimal.Value }[], stock: Decimal.Value) =>
  splitPriceVariance({ lines, stock }).map((s) => ({ toStock: num(s.toStock), toVariance: num(s.toVariance) }));

describe('splitPriceVariance', () => {
  it('E3-R10: delta −500.000 over 1.000 kg with 10 kg left -> −5.000 to stock, −495.000 to variance', () => {
    expect(split([{ delta: -500000, qtyBasis: 1000 }], 10)).toEqual([{ toStock: -5000, toVariance: -495000 }]);
  });

  it('no stock (0 or below) -> everything to variance', () => {
    expect(split([{ delta: 1234.56, qtyBasis: 100 }], 0)).toEqual([{ toStock: 0, toVariance: 1234.56 }]);
    expect(split([{ delta: -800, qtyBasis: 100 }], -25)).toEqual([{ toStock: 0, toVariance: -800 }]);
  });

  it('stock above qtyBasis -> everything to stock', () => {
    expect(split([{ delta: 777.77, qtyBasis: 100 }], 250)).toEqual([{ toStock: 777.77, toVariance: 0 }]);
    expect(split([{ delta: 777.77, qtyBasis: 100 }], 100)).toEqual([{ toStock: 777.77, toVariance: 0 }]);
  });

  it('rounds the stock part to 2 dp and keeps toStock + toVariance = delta', () => {
    const [s] = splitPriceVariance({ lines: [{ delta: 100, qtyBasis: 3 }], stock: 1 });
    expect(num(s.toStock)).toBe(33.33);
    expect(num(s.toVariance)).toBe(66.67);
  });

  it('two lines of the same item @1.000 kg with 500 kg in stock share the 500 kg (250 each)', () => {
    expect(split([{ delta: 100000, qtyBasis: 1000 }, { delta: -40000, qtyBasis: 1000 }], 500)).toEqual([
      { toStock: 25000, toVariance: 75000 },
      { toStock: -10000, toVariance: -30000 },
    ]);
  });

  it('gives the quantity rounding rest to the last line', () => {
    // capacity 1 kg over three 1-kg lines: 0,333 + 0,333 + 0,334.
    expect(split([{ delta: 300, qtyBasis: 1 }, { delta: 300, qtyBasis: 1 }, { delta: 300, qtyBasis: 1 }], 1)).toEqual([
      { toStock: 99.9, toVariance: 200.1 },
      { toStock: 99.9, toVariance: 200.1 },
      { toStock: 100.2, toVariance: 199.8 },
    ]);
  });

  it('refuses a qtyBasis of 0 or below, and a delta beyond 2 dp', () => {
    expect(() => splitPriceVariance({ lines: [{ delta: 100, qtyBasis: 0 }], stock: 10 })).toThrow(/qtyBasis must be above 0/);
    expect(() => splitPriceVariance({ lines: [{ delta: 100, qtyBasis: -1 }], stock: 10 })).toThrow(/qtyBasis must be above 0/);
    expect(() => splitPriceVariance({ lines: [{ delta: '1.005', qtyBasis: 1 }], stock: 10 })).toThrow(/at most 2 decimals/);
  });

  it('returns nothing for no lines', () => {
    expect(splitPriceVariance({ lines: [], stock: 10 })).toEqual([]);
  });
});

/** A locked item and a postRevaluation stand-in that applies the real revaluationSplit to it. */
function fakeItem(currentStock: number, stockValue: number) {
  const state = { stock: new Decimal(currentStock), value: new Decimal(stockValue) };
  mocks.lockInventoryRows.mockResolvedValue({
    items: new Map([['item-1', { id: 'item-1', currentStock: state.stock, stockValue: state.value }]]),
    stocks: new Map(),
  });
  mocks.postRevaluation.mockImplementation(async (_tx: unknown, i: { delta: Decimal }) => {
    const { toInventory, toCogs } = revaluationSplit(state.stock, state.value, i.delta);
    state.value = state.value.plus(toInventory);
    return { movement: { id: `rev-${mocks.postRevaluation.mock.calls.length}` }, valueDelta: toInventory, toCogs };
  });
}

const tx = {} as Prisma.TransactionClient;
const base = {
  itemId: 'item-1', referenceType: 'PurchaseInvoice' as const, referenceId: 'pi-1', referenceNumber: 'PI-202611-0001',
  date: new Date('2026-11-29T00:00:00Z'), fiscalYearId: 'fy-1', userId: 'u-1',
};

describe('postPurchaseVarianceInTx', () => {
  beforeEach(() => {
    mocks.lockInventoryRows.mockReset();
    mocks.postRevaluation.mockReset();
  });

  it('posts the stock part as a Revaluation of the receipt movement and returns the rest as variance', async () => {
    fakeItem(10, 55000);
    const res = await postPurchaseVarianceInTx(tx, {
      ...base, lines: [{ delta: -500000, qtyBasis: 1000, adjustsMovementId: 'sm-stt', notes: 'Selisih harga' }],
    });
    expect(mocks.lockInventoryRows).toHaveBeenCalledWith(tx, { itemIds: ['item-1'] });
    expect(mocks.postRevaluation).toHaveBeenCalledTimes(1);
    const call = mocks.postRevaluation.mock.calls[0][1];
    expect(num(call.delta)).toBe(-5000);
    expect(call).toMatchObject({
      itemId: 'item-1', referenceType: 'PurchaseInvoice', referenceId: 'pi-1', referenceNumber: 'PI-202611-0001',
      adjustsMovementId: 'sm-stt', notes: 'Selisih harga', createdById: 'u-1', fiscalYearId: 'fy-1',
    });
    expect(num(res.inventory)).toBe(-5000);
    expect(num(res.variance)).toBe(-495000);
    expect(res.revaluations).toHaveLength(1);
    expect(res.lines.map((l) => [num(l.inventory), num(l.variance)])).toEqual([[-5000, -495000]]);
  });

  it('does not call postRevaluation for a line without a stock part (no stock)', async () => {
    fakeItem(0, 0);
    const res = await postPurchaseVarianceInTx(tx, { ...base, lines: [{ delta: 2500, qtyBasis: 50, adjustsMovementId: 'sm-1' }] });
    expect(mocks.postRevaluation).not.toHaveBeenCalled();
    expect(num(res.inventory)).toBe(0);
    expect(num(res.variance)).toBe(2500);
    expect(res.revaluations).toEqual([]);
    expect(res.lines[0].revaluation).toBeNull();
  });

  it('sends a decrease beyond stock_value to variance, not to COGS', async () => {
    // 100 kg in stock worth 1.000; the PI lowers the batch by 3.000: stock can only lose 1.000.
    fakeItem(100, 1000);
    const res = await postPurchaseVarianceInTx(tx, { ...base, lines: [{ delta: -3000, qtyBasis: 100, adjustsMovementId: 'sm-1' }] });
    expect(num(mocks.postRevaluation.mock.calls[0][1].delta)).toBe(-3000);
    expect(num(res.inventory)).toBe(-1000);
    expect(num(res.variance)).toBe(-2000);
    expect(num(res.inventory.plus(res.variance))).toBe(-3000);
  });

  it('shares the item stock across all lines of the document (two lines, 500 kg for 2 x 1.000 kg)', async () => {
    fakeItem(500, 3000000);
    const res = await postPurchaseVarianceInTx(tx, {
      ...base,
      lines: [
        { delta: 100000, qtyBasis: 1000, adjustsMovementId: 'sm-a' },
        { delta: 60000, qtyBasis: 1000, adjustsMovementId: 'sm-b' },
      ],
    });
    expect(mocks.postRevaluation.mock.calls.map((c) => [num(c[1].delta), c[1].adjustsMovementId])).toEqual([
      [25000, 'sm-a'], [15000, 'sm-b'],
    ]);
    expect(num(res.inventory)).toBe(40000);
    expect(num(res.variance)).toBe(120000);
    expect(res.revaluations).toHaveLength(2);
  });

  it('writes no zero Revaluation once an earlier line has taken stock_value to 0', async () => {
    // 10 kg worth 3.000; two lines of 1.000 kg, each −1.000.000: each line's stock part is −5.000.
    fakeItem(10, 3000);
    const res = await postPurchaseVarianceInTx(tx, {
      ...base,
      lines: [
        { delta: -1000000, qtyBasis: 1000, adjustsMovementId: 'sm-a' },
        { delta: -1000000, qtyBasis: 1000, adjustsMovementId: 'sm-b' },
      ],
    });
    expect(mocks.postRevaluation.mock.calls.map((c) => c[1].adjustsMovementId)).toEqual(['sm-a']);
    expect(res.lines.map((l) => [num(l.inventory), num(l.variance), l.revaluation === null])).toEqual([
      [-3000, -997000, false],
      [0, -1000000, true],
    ]);
    expect(Object.is(res.lines[1].inventory.toNumber(), -0)).toBe(false);
    expect(res.revaluations).toHaveLength(1);
    expect(num(res.inventory)).toBe(-3000);
    expect(num(res.variance)).toBe(-1997000);
  });

  it('gives the same totals whatever the order of mixed-sign lines', async () => {
    // 10 kg worth 3.000 shared by two 10-kg lines (5 kg each): stock parts −4.000 and +2.500.
    // Decrease first would clip −4.000 at 3.000 (inventory −500, variance −2.500).
    const down = { delta: -8000, qtyBasis: 10, adjustsMovementId: 'sm-a' };
    const up = { delta: 5000, qtyBasis: 10, adjustsMovementId: 'sm-b' };
    const totals = [];
    for (const lines of [[down, up], [up, down]]) {
      mocks.postRevaluation.mockReset();
      fakeItem(10, 3000);
      const res = await postPurchaseVarianceInTx(tx, { ...base, lines });
      expect(mocks.postRevaluation.mock.calls.map((c) => c[1].adjustsMovementId)).toEqual(['sm-b', 'sm-a']);
      totals.push([num(res.inventory), num(res.variance)]);
    }
    expect(totals).toEqual([[-1500, -1500], [-1500, -1500]]);
  });

  it('keeps the per-line result in input order when increases post first', async () => {
    fakeItem(10, 3000);
    const res = await postPurchaseVarianceInTx(tx, {
      ...base,
      lines: [
        { delta: -8000, qtyBasis: 10, adjustsMovementId: 'sm-a' },
        { delta: 5000, qtyBasis: 10, adjustsMovementId: 'sm-b' },
      ],
    });
    expect(res.lines.map((l) => [num(l.inventory), num(l.variance)])).toEqual([[-4000, -4000], [2500, 2500]]);
  });

  it('refuses an item that does not exist', async () => {
    mocks.lockInventoryRows.mockResolvedValue({ items: new Map(), stocks: new Map() });
    await expect(postPurchaseVarianceInTx(tx, { ...base, lines: [{ delta: 1, qtyBasis: 1, adjustsMovementId: null }] }))
      .rejects.toThrow('Item stok tidak ditemukan.');
  });
});

describe('purchaseVarianceAccount', () => {
  const account = (over: Partial<{ isGroup: boolean; isActive: boolean }>) => ({
    id: 'a-511', accountNumber: '5.11', name: 'Selisih Harga Pembelian', rootType: 'EXPENSE', isGroup: false, isActive: true, ...over,
  });
  const txWith = (acc: ReturnType<typeof account>) =>
    ({ account: { findUnique: vi.fn(async () => acc) } }) as unknown as Prisma.TransactionClient;

  beforeEach(() => {
    mocks.mappedAccount.mockReset();
    mocks.mappedAccount.mockResolvedValue({ id: 'a-511', accountNumber: '5.11', name: 'Selisih Harga Pembelian' });
  });

  it('returns the mapped PURCHASE_PRICE_VARIANCE account', async () => {
    await expect(purchaseVarianceAccount(txWith(account({})))).resolves.toMatchObject({ id: 'a-511' });
    expect(mocks.mappedAccount.mock.calls[0][1]).toBe('PURCHASE_PRICE_VARIANCE');
  });

  it('refuses a group or an inactive account', async () => {
    await expect(purchaseVarianceAccount(txWith(account({ isGroup: true })))).rejects.toMatchObject({ code: 'ACCOUNT_GROUP' });
    await expect(purchaseVarianceAccount(txWith(account({ isActive: false })))).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
  });
});
