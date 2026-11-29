import Decimal from 'decimal.js';

/**
 * Mass units for the production cost basis and yield (E6-R5, owner decision #11). Units are free
 * text on the item master; only kg, ton and kuintal count as weight. Sak, karung, pcs and anything
 * else are not converted (a sack has no fixed weight), so such lines stay out of the kg basis and
 * the yield. Mirrored in client/src/lib/massUnits.ts: keep both lists the same.
 */
const KG_PER_UNIT: Readonly<Record<string, number>> = {
  kg: 1,
  kilogram: 1,
  ton: 1000,
  kuintal: 100,
};

/** Kilograms in one unit, null for a unit that is not a mass unit. Case and surrounding spaces are ignored. */
export function kgPerUnit(unit: string | null | undefined): number | null {
  if (unit == null) return null;
  return KG_PER_UNIT[unit.trim().toLowerCase()] ?? null;
}

/** The quantity in kg, null when the unit is not a mass unit. */
export function toKg(unit: string | null | undefined, qty: Decimal.Value): Decimal | null {
  const factor = kgPerUnit(unit);
  return factor == null ? null : new Decimal(qty).mul(factor);
}

/** Σ kg of the lines in a mass unit; the others are left out (0 when none is). */
export function sumKg(lines: ReadonlyArray<{ unit: string | null | undefined; quantity: Decimal.Value }>): Decimal {
  return lines.reduce((s, l) => s.plus(toKg(l.unit, l.quantity) ?? 0), new Decimal(0));
}
