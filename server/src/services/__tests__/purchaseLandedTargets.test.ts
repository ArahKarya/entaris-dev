import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  externalAllocationRows, externalDeltaByTarget, hasLandedTargets, landedTargetIdsOf, planExternalLanded, type LandedTarget,
} from '../purchaseLandedTargets';
import { PI_LANDED_COST_NO_BASIS } from '../purchaseInvoiceCalc';
import { CreatePurchaseInvoiceSchema } from '../../utils/schemas';

const target = (id: string, qty: number, cost: number): LandedTarget => ({
  id, sttNumber: `STT-${id}`, inventoryItemId: 'item', stockMovementId: `sm-${id}`,
  quantity: new Decimal(qty), lockedUnitCost: new Decimal(cost),
});

const targets = new Map([['a', target('a', 10_000, 5_000)], ['b', target('b', 2_000, 10_000)]]);
const haul = (amount: number, ids: string[], basis?: 'DPP' | 'QTY') => ({
  itemName: 'Angkut', quantity: 1, rate: amount, isLandedCost: true,
  landedTargets: ids.map((goodsReceiptItemId) => ({ goodsReceiptItemId })), landedBasis: basis ?? null,
});
const amountsOf = (items: ReadonlyArray<{ rate: number }>) => items.map((l) => new Decimal(l.rate));

describe('planExternalLanded', () => {
  it('spreads by DPP (STT value at its locked cost) by default, rounding on the last target', () => {
    const items = [haul(1_000_000, ['a', 'b'])];
    const [source] = planExternalLanded(items, amountsOf(items), targets);
    // 50 jt vs 20 jt.
    expect(source!.basis).toBe('DPP');
    expect(source!.bases.map((b) => b.toFixed(2))).toEqual(['50000000.00', '20000000.00']);
    expect(source!.shares.map((s) => s.toFixed(2))).toEqual(['714285.71', '285714.29']);
  });

  it('spreads by quantity with QTY', () => {
    const items = [haul(1_200_000, ['a', 'b'], 'QTY')];
    const [source] = planExternalLanded(items, amountsOf(items), targets);
    expect(source!.shares.map((s) => s.toFixed(2))).toEqual(['1000000.00', '200000.00']);
  });

  it('skips lines without targets and keeps the line index', () => {
    const items = [{ itemName: 'Jasa', quantity: 1, rate: 5 }, haul(100, ['b'])];
    const sources = planExternalLanded(items, amountsOf(items), targets);
    expect(sources.map((s) => [s.lineIndex, s.targetIds])).toEqual([[1, ['b']]]);
  });

  it('refuses targets that weigh nothing (PI_LANDED_COST_NO_BASIS)', () => {
    const zero = new Map([['z', target('z', 100, 0)]]);
    const items = [haul(100, ['z'])];
    expect(() => planExternalLanded(items, amountsOf(items), zero)).toThrow(expect.objectContaining({ code: PI_LANDED_COST_NO_BASIS }));
  });
});

describe('externalDeltaByTarget / externalAllocationRows', () => {
  it('adds the lines per target and writes one row per line and target, zero shares left out', () => {
    const items = [haul(300, ['a', 'b'], 'QTY'), haul(50, ['b']), haul(0, ['a'])];
    const sources = planExternalLanded(items, amountsOf(items), targets);
    expect([...externalDeltaByTarget(sources)].map(([id, d]) => [id, d.toFixed(2)])).toEqual([['a', '250.00'], ['b', '100.00']]);
    const rows = externalAllocationRows(sources, ['l0', 'l1', 'l2'], new Map([['a', 'rev-a'], ['b', null]]));
    expect(rows.map((r) => [r.purchaseInvoiceItemId, r.goodsReceiptItemId, r.basis, r.basisValue.toString(), r.amount.toFixed(2), r.stockMovementId]))
      .toEqual([
        ['l0', 'a', 'QTY', '10000', '250.00', 'rev-a'],
        ['l0', 'b', 'QTY', '2000', '50.00', null],
        ['l1', 'b', 'DPP', '20000000', '50.00', null],
      ]);
  });
});

describe('landedTargetIdsOf / hasLandedTargets', () => {
  it('lists every target once, sorted', () => {
    expect(landedTargetIdsOf([haul(1, ['b', 'a']), haul(1, ['a']), { itemName: 'x', quantity: 1, rate: 1 }])).toEqual(['a', 'b']);
    expect(hasLandedTargets(haul(1, []))).toBe(false);
  });
});

describe('CreatePurchaseInvoiceSchema landed targets', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const body = (item: Record<string, unknown>) => ({ date: '2206-03-10', partyId: 'p', items: [{ itemName: 'Angkut', quantity: 1, rate: 100, ...item }] });

  it('accepts targets and a basis on a landed-cost line', () => {
    expect(CreatePurchaseInvoiceSchema.safeParse(body({ isLandedCost: true, landedTargets: [{ goodsReceiptItemId: id }], landedBasis: 'QTY' })).success).toBe(true);
  });

  it('refuses targets on a line that is not landed cost, and a basis without targets', () => {
    expect(CreatePurchaseInvoiceSchema.safeParse(body({ landedTargets: [{ goodsReceiptItemId: id }] })).success).toBe(false);
    expect(CreatePurchaseInvoiceSchema.safeParse(body({ isLandedCost: true, landedBasis: 'DPP' })).success).toBe(false);
  });
});
