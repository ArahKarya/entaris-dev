import type { AgingRow } from './ReportPDF';

/** One party row of GET /reports/aging (server services/reports/agingViews.ts agingReportView). */
interface AgingApiParty {
  name: string;
  current: number;
  d1to30: number;
  d31to60: number;
  d61to90: number;
  over90: number;
  adjustments: number;
  difference: number;
  total: number;
}

export interface AgingPdfData {
  rows: AgingRow[];
  totals: AgingRow;
  /** Business day of the position (YYYY-MM-DD); null for a body without one. */
  asOf: string | null;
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
  };
}

/**
 * Aging PDF props from the GET /reports/aging body: one row per party with what has no age
 * (adjustments + the difference against the GL) in its own column, so every row adds up to its total
 * and the grand total is the GL. The old array body (per name, before PR-9.A3) still maps.
 */
export function agingPdfProps(body: unknown): AgingPdfData {
  const b = (body ?? {}) as { parties?: AgingApiParty[]; asOf?: string };
  const rows = Array.isArray(b.parties)
    ? b.parties.map(row)
    : (Array.isArray(body) ? body : []).map((r) => ({
      name: r.name, current: num(r.current), d1_30: num(r[1]), d31_60: num(r[31]), d61_90: num(r[61]), d91_plus: num(r[91]), unaged: 0, total: num(r.total),
    }));
  const sum = (k: keyof Omit<AgingRow, 'name'>) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
  return {
    rows,
    totals: {
      name: 'TOTAL', current: sum('current'), d1_30: sum('d1_30'), d31_60: sum('d31_60'), d61_90: sum('d61_90'), d91_plus: sum('d91_plus'),
      unaged: sum('unaged'), total: sum('total'),
    },
    asOf: typeof b.asOf === 'string' ? b.asOf : null,
  };
}
