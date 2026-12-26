/**
 * True for a real calendar day `YYYY-MM-DD`, optionally with a time part. `new Date` alone reads
 * 05/03/2026 as 3 May and rolls 31 February over into March.
 */
export function isCalendarDate(value: string | null | undefined): value is string {
  const day = /^(\d{4}-\d{2}-\d{2})(?:T.+)?$/.exec(value ?? '')?.[1];
  if (!day || Number.isNaN(new Date(value as string).getTime())) return false;
  const midnight = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(midnight.getTime()) && midnight.toISOString().slice(0, 10) === day;
}
