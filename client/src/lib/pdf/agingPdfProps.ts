import type { AgingRow, AgingSummary } from './ReportPDF';

/** One party row of GET /reports/aging (server services/reports/agingViews.ts agingReportView). */
interface AgingApiParty {
  name: string;
  current: number;
  d1to30: number;
  d31to60: number;
  d61to90: number;
  over90: number;
  opening?: number;
  adjustments: number;
  difference: number;
  total: number;
}

interface AgingApiBody {
  parties?: AgingApiParty[];
  asOf?: string;
  documents?: number;
  opening?: number;
  adjustments?: number;
  difference?: number;
  glTotal?: number;
}

export interface AgingPdfData {
  rows: AgingRow[];
  totals: AgingRow;
  /** Business day of the position (YYYY-MM-DD); null for a body without one. */
  asOf: string | null;
  /** Aged total + manual adjustments + GL difference = GL balance, as the page footer; null for the old array body. */
  summary: AgingSummary | null;
}

const num = (v: unknown): number => Number(v ?? 0);

function row(p: AgingApiParty): AgingRow {
  return {
    name: p.name,
    current: num(p.current),
    d1_30: num(p.d1to30),
    d31_60: num(p.d31to60),
    d61_90: num(p.d61to90),
    d91_plus: num(p.over90),
    unaged: num(p.adjustments) + num(p.difference),
    total: num(p.total),
    review: num(p.difference) !== 0,
  };
}

/** Body totals, falling back to the party sums for a body without them. */
function summary(b: AgingApiBody, parties: AgingApiParty[], agedTotal: number, total: number): AgingSummary {
  const partySum = (k: 'opening' | 'adjustments' | 'difference') => parties.reduce((s, p) => s + num(p[k]), 0);
  const pick = (v: number | undefined, fallback: number) => (typeof v === 'number' ? v : fallback);
  return {
    agedTotal: typeof b.documents === 'number' ? b.documents + num(b.opening) : agedTotal,
    opening: pick(b.opening, partySum('opening')),
    adjustments: pick(b.adjustments, partySum('adjustments')),
    difference: pick(b.difference, partySum('difference')),
    glTotal: pick(b.glTotal, total),
    partiesWithDifference: parties.filter((p) => num(p.difference) !== 0).length,
  };
}

/**
 * Aging PDF props from the GET /reports/aging body: one row per party with what has no age
 * (adjustments + the difference against the GL) in its own column, so every row adds up to its total
 * and the grand total is the GL. A party with a GL difference is marked for review even when its
 * adjustments offset it, and the summary splits the opening, adjustments and difference as the page
 * footer does. The old array body (per name, before PR-9.A3) still maps.
 */
export function agingPdfProps(body: unknown): AgingPdfData {
  const b = (body ?? {}) as AgingApiBody;
  const parties = Array.isArray(b.parties) ? b.parties : null;
  const rows = parties
    ? parties.map(row)
    : (Array.isArray(body) ? body : []).map((r) => ({
      name: r.name, current: num(r.current), d1_30: num(r[1]), d31_60: num(r[31]), d61_90: num(r[61]), d91_plus: num(r[91]), unaged: 0, total: num(r.total),
    }));
  const sum = (k: keyof Omit<AgingRow, 'name' | 'review'>) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
  const totals: AgingRow = {
    name: 'TOTAL', current: sum('current'), d1_30: sum('d1_30'), d31_60: sum('d31_60'), d61_90: sum('d61_90'), d91_plus: sum('d91_plus'),
    unaged: sum('unaged'), total: sum('total'),
  };
  const agedTotal = totals.current + totals.d1_30 + totals.d31_60 + totals.d61_90 + totals.d91_plus;
  return {
    rows,
    totals,
    asOf: typeof b.asOf === 'string' ? b.asOf : null,
    summary: parties ? summary(b, parties, agedTotal, totals.total) : null,
  };
}
