import { describe, expect, it } from 'vitest';
import { kgPerUnit, sumKg, toKg } from '../massUnits';

describe('toKg (owner decision #11: kg, ton, kuintal only)', () => {
  it.each([
    ['Kg', 1, '1'],
    ['kg', 2.5, '2.5'],
    [' KILOGRAM ', 3, '3'],
    ['Ton', 2, '2000'],
    ['ton', 0.25, '250'],
    ['Kuintal', 1.5, '150'],
  ])('%s x %s -> %s kg', (unit, qty, kg) => {
    expect(toKg(unit, qty)?.toString()).toBe(kg);
  });

  it.each(['Pcs', 'Karung', 'Sak', 'Liter', '', 't', 'kw', 'qq', 'kgs'])('%s is not a mass unit', (unit) => {
    expect(toKg(unit, 10)).toBeNull();
    expect(kgPerUnit(unit)).toBeNull();
  });

  it('a missing unit is not a mass unit', () => {
    expect(toKg(null, 10)).toBeNull();
    expect(toKg(undefined, 10)).toBeNull();
  });

  it('keeps decimals exact', () => {
    expect(toKg('Ton', '0.001')?.toString()).toBe('1');
    expect(toKg('Kuintal', '0.333')?.toString()).toBe('33.3');
  });
});

describe('sumKg', () => {
  it('2 Ton + 500 kg -> 2.500 kg; non-mass lines are left out', () => {
    const total = sumKg([
      { unit: 'Ton', quantity: 2 },
      { unit: 'Kg', quantity: 500 },
      { unit: 'Pcs', quantity: 400 },
    ]);
    expect(total.toString()).toBe('2500');
  });

  it('no mass line -> 0', () => {
    expect(sumKg([{ unit: 'Pcs', quantity: 400 }]).toString()).toBe('0');
    expect(sumKg([]).toString()).toBe('0');
  });
});
