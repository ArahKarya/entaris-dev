// perf section of the read-only reports audit (plan §2.7, rule 16): EXPLAIN (ANALYZE, BUFFERS) of
// the query shapes services/ledger/ledgerQueries.ts (9.F1) will run, over the whole ledger of the
// database it is pointed at (a production dump copy). Its numbers decide whether 9.F1 adds the two
// partial ALE indexes. These are measuring copies, not a ledger query module: reports never call them.

import { Prisma } from '@prisma/client';
import { addDays, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import type { ReportsAuditRow, Tx } from './reportsAuditTypes';

export interface PerfBounds {
  /** Start of the business year of today (range start of the trial and movements shapes). */
  start: Date;
  /** Start of the business day after today (the asOf bound). */
  lt: Date;
  /** Account with the most active ledger rows (the ledger lines page), '' when the ledger is empty. */
  busiestAccountId: string;
}

/** Name and SELECT of each measured shape, in ledgerQueries order (§2.2). */
export function perfQueries(b: PerfBounds): readonly (readonly [string, Prisma.Sql])[] {
  const ale = Prisma.sql`accounting_ledger_entries e`;
  return [
    ['accountBalancesAsOf', Prisma.sql`SELECT e.account_id, SUM(e.debit) AS debit, SUM(e.credit) AS credit FROM ${ale}
      WHERE NOT e.is_cancelled AND e.date < ${b.lt} GROUP BY e.account_id`],
    ['accountTrial', Prisma.sql`SELECT e.account_id, SUM(e.debit - e.credit) FILTER (WHERE e.date < ${b.start}) AS opening,
      SUM(e.debit) FILTER (WHERE e.date >= ${b.start}) AS debit, SUM(e.credit) FILTER (WHERE e.date >= ${b.start}) AS credit FROM ${ale}
      WHERE NOT e.is_cancelled AND e.date < ${b.lt} GROUP BY e.account_id`],
    ['accountMovements-excluding-OPENING', Prisma.sql`SELECT e.account_id, SUM(e.debit) AS debit, SUM(e.credit) AS credit FROM ${ale}
      LEFT JOIN journal_entries je ON e.reference_type = 'JournalEntry' AND je.id = e.reference_id
      WHERE NOT e.is_cancelled AND e.date >= ${b.start} AND e.date < ${b.lt} AND je.source_type IS DISTINCT FROM 'OPENING'
      GROUP BY e.account_id`],
    ['partyBalancesAsOf', Prisma.sql`SELECT e.party_id, e.account_id, SUM(e.debit - e.credit) AS balance FROM ${ale}
      WHERE NOT e.is_cancelled AND e.date < ${b.lt}
        AND e.account_id IN (SELECT m.account_id FROM system_account_mappings m WHERE m.role IN ('AR', 'AP'))
      GROUP BY e.party_id, e.account_id`],
    ['ledgerLines', Prisma.sql`SELECT e.id, e.date, e.debit, e.credit FROM ${ale}
      WHERE NOT e.is_cancelled AND e.account_id = ${b.busiestAccountId} AND e.date >= ${b.start} AND e.date < ${b.lt}
      ORDER BY e.date, e.created_at, e.id LIMIT 500`],
  ];
}

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
}

interface ExplainJson {
  Plan: PlanNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}

/**
 * Indexes a Bitmap Heap Scan reads through: its Bitmap Index Scan children carry the Index Name
 * but no Relation Name, under BitmapAnd / BitmapOr when several are combined.
 */
const bitmapIndexes = (n: PlanNode): string[] => (n.Plans ?? []).flatMap((c) =>
  (c['Node Type'] === 'Bitmap Index Scan' && c['Index Name'] ? [c['Index Name']] : bitmapIndexes(c)));

/** One line per plan: times, rows, buffers, and how the ledger table was read. */
export function summarizePlan(explain: unknown): string {
  const top = (Array.isArray(explain) ? explain[0] : explain) as ExplainJson | undefined;
  if (!top?.Plan) return 'no plan returned';
  const reads: string[] = [];
  const walk = (n: PlanNode) => {
    if (n['Relation Name'] === 'accounting_ledger_entries') {
      const indexes = n['Index Name'] ? [n['Index Name']] : bitmapIndexes(n);
      reads.push(indexes.length > 0 ? `${n['Node Type']} using ${indexes.join(' + ')}` : `${n['Node Type']}`);
    }
    for (const c of n.Plans ?? []) walk(c);
  };
  walk(top.Plan);
  const p = top.Plan;
  return [
    `execution ${top['Execution Time'] ?? '?'} ms, planning ${top['Planning Time'] ?? '?'} ms, ${p['Actual Rows'] ?? '?'} row(s)`,
    `buffers hit ${p['Shared Hit Blocks'] ?? 0} read ${p['Shared Read Blocks'] ?? 0}`,
    `ledger read by ${reads.length > 0 ? [...new Set(reads)].join('; ') : 'nothing'}`,
  ].join('; ');
}

/** The bounds of today's business year and day, and the busiest account. */
export async function perfBounds(tx: Tx, now: Date = new Date()): Promise<PerfBounds> {
  const today = businessToday(now);
  const busiest = await tx.$queryRaw<{ account_id: string }[]>`
    SELECT account_id FROM accounting_ledger_entries WHERE NOT is_cancelled GROUP BY account_id ORDER BY count(*) DESC, account_id LIMIT 1`;
  return {
    start: startOfBusinessDay(`${today.slice(0, 4)}-01-01`),
    lt: startOfBusinessDay(addDays(today, 1)),
    busiestAccountId: busiest[0]?.account_id ?? '',
  };
}

/** Runs EXPLAIN (ANALYZE, BUFFERS) of every shape; read-only (a SELECT is executed, nothing written). */
export async function runPerf(tx: Tx): Promise<ReportsAuditRow[]> {
  const bounds = await perfBounds(tx);
  const rows: ReportsAuditRow[] = [];
  for (const [name, query] of perfQueries(bounds)) {
    const [plan] = await tx.$queryRaw<{ 'QUERY PLAN': unknown }[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
    rows.push({ section: 'perf', cause: 'plan', key: name, document: name, date: null, who: null, amount: null, detail: summarizePlan(plan?.['QUERY PLAN']) });
  }
  return rows;
}
