import { describe, expect, it } from 'vitest';
import {
  allocateLandedTargets,
  landedTargetsPayload,
  resolveTargets,
  targetWeight,
  toggleLandedTarget,
  usesLandedTargets,
  type LandedTargetOption,
} from './landed-targets';

const option = (over: Partial<LandedTargetOption>): LandedTargetOption => ({
  goodsReceiptItemId: 'gri-a',
  goodsReceiptId: 'stt-a',
  sttNumber: 'STT-202611-0001',
  date: '2026-11-10T00:00:00.000Z',
  supplier: { id: 'farmer-a', name: 'Petani A' },
  itemName: 'Gabah',
  quantity: '10000',
  unit: 'Kg',
  lockedUnitCost: '5000', priceBeforeVat: '5000',
  value: '50000000.00',
  landedCarried: '0.00',
  ...over,
});

const paddyA = option({});
const paddyC = option({ goodsReceiptItemId: 'gri-c', sttNumber: 'STT-202611-0002', quantity: '1000', lockedUnitCost: '4000', priceBeforeVat: '4000', value: '4000000.00' });

describe('targetWeight (mirror of targetWeightLine, E5-R14)', () => {
  it('DPP weighs the STT value, QTY the physical quantity; unresolved targets have none', () => {
    expect(targetWeight(paddyA, 'DPP')).toBe(50_000_000);
    expect(targetWeight(paddyA, 'QTY')).toBe(10_000);
    expect(targetWeight(option({ quantity: '0.125', lockedUnitCost: '3', priceBeforeVat: '3' }), 'DPP')).toBe(0.38);
    expect(targetWeight({ goodsReceiptItemId: 'gri-x' }, 'DPP')).toBeNull();
  });
});

describe('allocateLandedTargets (mirror of planExternalLanded)', () => {
  it('PRD acceptance: hauling 3 jt on farmer A\'s 10.000 kg goes to that STT line whole', () => {
    expect(allocateLandedTargets(3_000_000, [paddyA], 'DPP')).toEqual([3_000_000]);
  });

  it('two Suppliers\' STTs by DPP: cents on the last target, as on the server', () => {
    expect(allocateLandedTargets(3_000_000, [paddyA, paddyC], 'DPP')).toEqual([2_777_777.78, 222_222.22]);
  });

  it('by QTY the 10.000 kg and 1.000 kg split 10:1', () => {
    expect(allocateLandedTargets(1_100_000, [paddyA, paddyC], 'QTY')).toEqual([1_000_000, 100_000]);
  });

  it('nothing to spread over: no target, an unresolved one, or no weight', () => {
    expect(allocateLandedTargets(1000, [], 'DPP')).toBeNull();
    expect(allocateLandedTargets(1000, [{ goodsReceiptItemId: 'gri-x' }], 'DPP')).toBeNull();
    expect(allocateLandedTargets(1000, [option({ lockedUnitCost: '0', priceBeforeVat: '0', value: '0' })], 'DPP')).toBeNull();
    expect(allocateLandedTargets(0, [paddyA], 'DPP')).toEqual([0]);
  });
});

it('weighs by the price before PPN, not by the cost that carries uncredited PPN', () => {
  const withVat = option({ quantity: '100', lockedUnitCost: '11100', priceBeforeVat: '10000' });
  const credited = option({ quantity: '100', lockedUnitCost: '10000', priceBeforeVat: '10000' });
  expect(allocateLandedTargets(211_000, [credited, withVat], 'DPP')).toEqual([105_500, 105_500]);
});

describe('picking targets', () => {
  it('toggles a target in pick order, without changing the input', () => {
    const picked = toggleLandedTarget([], paddyA);
    const both = toggleLandedTarget(picked, paddyC);
    expect(both.map((x) => x.goodsReceiptItemId)).toEqual(['gri-a', 'gri-c']);
    expect(toggleLandedTarget(both, paddyA).map((x) => x.goodsReceiptItemId)).toEqual(['gri-c']);
    expect(picked).toHaveLength(1);
  });

  it('resolves targets carried over by id only; null when nothing changed', () => {
    const refs = [{ goodsReceiptItemId: 'gri-a' }, paddyC];
    const resolved = resolveTargets(refs, [paddyA]);
    expect(resolved?.[0]).toMatchObject({ sttNumber: 'STT-202611-0001', lockedUnitCost: '5000', priceBeforeVat: '5000' });
    expect(resolved?.[1]).toBe(paddyC);
    expect(resolveTargets(resolved!, [paddyA])).toBeNull();
    expect(resolveTargets([{ goodsReceiptItemId: 'gri-z' }], [paddyA])).toBeNull();
  });
});

describe('landedTargetsPayload', () => {
  it('sends ids and the basis (DPP when unset) only for a landed line with targets', () => {
    expect(landedTargetsPayload({ isLandedCost: true, landedTargets: [paddyA, paddyC] })).toEqual({
      landedTargets: [{ goodsReceiptItemId: 'gri-a' }, { goodsReceiptItemId: 'gri-c' }],
      landedBasis: 'DPP',
    });
    expect(landedTargetsPayload({ isLandedCost: true, landedTargets: [paddyA], landedBasis: 'QTY' }).landedBasis).toBe('QTY');
    expect(landedTargetsPayload({ isLandedCost: true, landedTargets: null })).toEqual({});
    expect(landedTargetsPayload({ isLandedCost: false, landedTargets: [paddyA] })).toEqual({});
    expect(usesLandedTargets({ isLandedCost: true, landedTargets: [] })).toBe(true);
  });
});
