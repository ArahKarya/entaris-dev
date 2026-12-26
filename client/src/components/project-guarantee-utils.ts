/** Project guarantee rules shared by the list and the settlement form. Pure functions. */
import i18n from '@/i18n';
import { toLocalIsoDate } from '@/lib/date';
import { toCents } from '@/lib/format';
import type { ProjectGuaranteeRow } from './ProjectGuaranteeDetailSheet';

/** Largest remainder (Rp) a settlement may round off (server: guaranteePosting.ts GUARANTEE_ROUNDING_LIMIT). */
export const GUARANTEE_ROUNDING_LIMIT = 1;

/** Guarantee types are stored as these Indonesian values; only their labels are translated. */
export const GUARANTEE_TYPES = ['Penawaran', 'Pelaksanaan', 'Pemeliharaan', 'Lainnya'] as const;
const GUARANTEE_TYPE_KEY = {
  Penawaran: 'bid',
  Pelaksanaan: 'performance',
  Pemeliharaan: 'maintenance',
  Lainnya: 'other',
} as const satisfies Record<(typeof GUARANTEE_TYPES)[number], string>;

export function guaranteeTypeLabel(value: string): string {
  const key = GUARANTEE_TYPE_KEY[value as keyof typeof GUARANTEE_TYPE_KEY];
  return key ? i18n.t(`finance:projectGuarantees.guaranteeType.${key}`) : value;
}

const atMostTwoDecimals = (n: number) => Number(n.toFixed(2)) === n;

/** Calendar day of a stored document date: UTC midnight, or local midnight on old rows. */
export function documentDay(iso: string): string {
  const d = new Date(iso);
  return d.getTime() % 86_400_000 === 0 ? d.toISOString().slice(0, 10) : toLocalIsoDate(d);
}

/** Account as "1.8 · Uang Jaminan", or a dash. */
export const accountLabel = (a: { accountNumber: string | null; name: string | null } | null | undefined): string =>
  a?.accountNumber ? `${a.accountNumber} · ${a.name ?? ''}` : '—';

/**
 * The first day the server accepts for the next settlement: the deposit, the last active settlement,
 * and for a guarantee registered without a journal the day it starts to count.
 */
export function earliestSettlementDay(g: Pick<ProjectGuaranteeRow, 'date' | 'openingAsOf' | 'settlements'>): string {
  const active = (g.settlements ?? []).filter((s) => !s.isCancelled).map((s) => s.date);
  return [g.date, ...active, ...(g.openingAsOf ? [g.openingAsOf] : [])]
    .map(documentDay)
    .reduce((latest, day) => (day > latest ? day : latest));
}

export interface SettlementFigures {
  total: number;
  /** Left after the settlement and its rounding, never negative. */
  after: number;
  /** The remainder that may be rounded off; 0 when there is none or it is above the limit. */
  roundable: number;
  /** The remainder is rounded off: asked for and allowed. */
  rounded: boolean;
  problem: 'total' | 'decimals' | null;
  valid: boolean;
}

/** Amounts of a settlement, compared in cents: the server allows no tolerance. */
export function settlementFigures(input: {
  outstanding: number; returned: number; forfeited: number; roundRequested: boolean;
}): SettlementFigures {
  const total = toCents(input.returned) + toCents(input.forfeited);
  const left = toCents(input.outstanding) - total;
  const roundable = left > 0 && left <= GUARANTEE_ROUNDING_LIMIT * 100 ? left : 0;
  const rounded = input.roundRequested && roundable > 0;
  const problem = !atMostTwoDecimals(input.returned) || !atMostTwoDecimals(input.forfeited)
    ? 'decimals'
    : left < 0 ? 'total' : null;
  return {
    total: total / 100,
    after: rounded ? 0 : Math.max(0, left) / 100,
    roundable: roundable / 100,
    rounded,
    problem,
    valid: problem === null && (total > 0 || rounded),
  };
}
