import { describe, expect, it } from 'vitest';
import { kgPerUnit, sumKg, toKg } from './massUnits';

describe('massUnits (mirror of the server list)', () => {
  it.each([
    ['Kg', 1, 1],
    [' KILOGRAM ', 3, 3],
    ['Ton', 2, 2000],
    ['kuintal', 1.5, 150],
  ])('%s x %s -> %s kg', (unit, qty, kg) => {
    expect(toKg(unit, qty)).toBe(kg);
  });

  it.each(['Pcs', 'Karung', 'Sak', '', 't', 'kw'])('%s is not a mass unit', (unit) => {
    expect(toKg(unit, 10)).toBeNull();
    expect(kgPerUnit(unit)).toBeNull();
  });

  it('2 Ton + 500 kg -> 2.500 kg; non-mass lines are left out', () => {
    expect(sumKg([{ unit: 'Ton', quantity: 2 }, { unit: 'Kg', quantity: 500 }, { unit: 'Pcs', quantity: 400 }])).toBe(2500);
    expect(sumKg([{ unit: undefined, quantity: 5 }])).toBe(0);
  });
});
