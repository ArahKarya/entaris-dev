/**
 * Fiscal years of the seed. 2026 stays for the books that start there; a new installation also gets the year of
 * today (WIB), so its first document of today does not fail with FISCAL_YEAR_MISSING (screen check M7, wave 3 open
 * point 7). Pure parts are exported for tests; the runtime image has prisma/ only, so nothing comes from src/.
 */
import type { PrismaClient } from '@prisma/client';

export const SEED_FISCAL_YEAR = { name: '2026', startDate: '2026-01-01', endDate: '2026-12-31' } as const;

export interface SeedYear {
  name: string;
  startDate: string;
  endDate: string;
}

/** Today in Asia/Jakarta as YYYY-MM-DD. */
export const businessDayOf = (now: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** The calendar year holding `day`. */
export function calendarYearOf(day: string): SeedYear {
  const year = day.slice(0, 4);
  return { name: year, startDate: `${year}-01-01`, endDate: `${year}-12-31` };
}

const holds = (year: { startDate: Date; endDate: Date }, day: string): boolean =>
  year.startDate.toISOString().slice(0, 10) <= day && day <= year.endDate.toISOString().slice(0, 10);

/** Creates 2026 and, when no year holds today, the calendar year of today. Returns the names it made sure of. */
export async function seedFiscalYears(prisma: Pick<PrismaClient, 'fiscalYear'>, now: Date = new Date()): Promise<string[]> {
  const asDates = (y: SeedYear) => ({ name: y.name, startDate: new Date(y.startDate), endDate: new Date(y.endDate) });
  await prisma.fiscalYear.upsert({ where: { name: SEED_FISCAL_YEAR.name }, update: {}, create: asDates(SEED_FISCAL_YEAR) });
  const today = businessDayOf(now);
  const years = await prisma.fiscalYear.findMany({ select: { startDate: true, endDate: true } });
  if (years.some((y) => holds(y, today))) return [SEED_FISCAL_YEAR.name];
  const current = calendarYearOf(today);
  await prisma.fiscalYear.upsert({ where: { name: current.name }, update: {}, create: asDates(current) });
  return [SEED_FISCAL_YEAR.name, current.name];
}
