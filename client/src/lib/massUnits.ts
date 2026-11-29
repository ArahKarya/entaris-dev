/**
 * Mass units for the production cost basis and yield preview (E6-R5, owner decision #11). Mirror of
 * server/src/utils/massUnits.ts: keep both lists the same. Only kg, ton and kuintal count as
 * weight; sak, karung, pcs and other units stay out of the kg basis and the yield.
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
export function toKg(unit: string | null | undefined, qty: number): number | null {
  const factor = kgPerUnit(unit);
  return factor == null ? null : qty * factor;
}

/** Σ kg of the lines in a mass unit; the others are left out (0 when none is). */
export function sumKg(lines: ReadonlyArray<{ unit: string | null | undefined; quantity: number }>): number {
  return lines.reduce((s, l) => s + (toKg(l.unit, l.quantity) ?? 0), 0);
}
