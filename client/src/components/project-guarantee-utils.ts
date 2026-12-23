/** Project guarantee rules shared by the list, the settlement form and the export. Pure functions. */
import i18n from '@/i18n';
import { toLocalIsoDate } from '@/lib/date';
import { formatDate, formatRupiah, toNumber, type RupiahOptions } from '@/lib/format';
import { getStatusLabel } from '@/lib/status';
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

/** Rupiah with the cents when there are any, so a remainder of Rp 0,01 does not read as Rp 0. */
export function exactRupiah(value: string | number | null | undefined, options: RupiahOptions = {}): string {
  const n = toNumber(value) ?? 0;
  return formatRupiah(n, { ...options, decimals: toCents(n) % 100 === 0 ? 0 : 2 });
}

const toCents = (n: number) => Math.round(n * 100);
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

const col = (key: 'number' | 'date' | 'party' | 'type' | 'project' | 'reference' | 'due' | 'amount' | 'returned'
  | 'forfeited' | 'outstanding' | 'status' | 'account' | 'inLedger' | 'yes' | 'no' | 'notes') => i18n.t(`finance:projectGuarantees.export.${key}`);

/** Excel rows of the list; with an as-of date also the account holding the remainder that day. */
export function toGuaranteeExportRows(rows: readonly ProjectGuaranteeRow[], asOf: string): Record<string, unknown>[] {
  return rows.map((g) => ({
    [col('number')]: g.guaranteeNumber,
    [col('date')]: formatDate(g.date),
    [col('party')]: g.party?.name ?? '',
    [col('type')]: guaranteeTypeLabel(g.guaranteeType),
    [col('project')]: g.projectName,
    [col('reference')]: g.referenceNo ?? '',
    [col('due')]: g.expectedReturnDate ? formatDate(g.expectedReturnDate) : '',
    [col('amount')]: toNumber(g.amount) ?? 0,
    [col('returned')]: g.totalReturned,
    [col('forfeited')]: g.totalForfeited,
    [col('outstanding')]: g.outstanding,
    [col('status')]: getStatusLabel(g.statusAsOf ?? g.status, 'project_guarantee'),
    ...(asOf ? {
      [col('account')]: accountLabel(g.guaranteeAccount),
      [col('inLedger')]: g.comparedToGl === false ? col('no') : col('yes'),
    } : {}),
    [col('notes')]: g.notes ?? '',
  }));
}
