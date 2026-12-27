// The cogs-queue and sales-totals sections of the audit of old ledger data (plan step 11, PR-11.0a).
//   cogs-queue    the old COGS queue: rows of cancelled invoices that are still open or were settled and
//                 never closed, open rows of active invoices before or after the item's
//                 ValuationBaseline, and the active settlement journals of cancelled invoices (open
//                 questions #7 and #18; E3-R17)
//   sales-totals  per sales document table, active documents with a negative total and whether the CHECK
//                 on it is validated (open question #12); the documents themselves are listed by
//                 e8-sales-payment-audit, whose query is used here

import { Prisma } from '@prisma/client';
import { businessDay } from '../../utils/periodGuard';
import { LEGACY_COGS_SETTLE } from '../cogsBackfillService';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { SALES_DOC_TOTAL_CONSTRAINTS } from '../salesDocTotals';
import { finding, type LegacyFinding, type Tx } from './legacyAuditTypes';
import { salesTotalsSql } from './salesPaymentAuditSql';

interface QueueRow {
  id: string; invoice: string; date: Date; invoiceStatus: string; status: string; pending: string; original: string; costAtSale: string;
  itemId: string; item: string; average: string; stock: string; year: string;
}

const OPEN_QUEUE_STATUSES: readonly string[] = ['Pending', 'PartiallySettled'];

/** Queue rows still open, and those of a cancelled invoice that were not closed with it. */
export const cogsQueueSql = (): Prisma.Sql => Prisma.sql`
  SELECT q.id, si.invoice_number AS invoice, si.date, si.status::text AS "invoiceStatus", q.status, q.qty_pending::text AS pending,
         q.qty_original::text AS original, q.cost_at_sale::text AS "costAtSale", i.id AS "itemId", concat_ws(' ', i.code, i.name) AS item,
         i.average_cost::text AS average, i.current_stock::text AS stock, fy.name AS year
    FROM cogs_backfill_queue q
    JOIN sales_invoices si ON si.id = q.sales_invoice_id
    JOIN inventory_items i ON i.id = q.inventory_item_id
    JOIN fiscal_years fy ON fy.id = q.fiscal_year_id
   WHERE q.status IN (${Prisma.join([...OPEN_QUEUE_STATUSES])}) OR (si.status = 'Cancelled' AND q.status <> 'Cancelled')
   ORDER BY i.code, si.date, q.id`;

interface SettleJournalRow {
  id: string; number: string; date: Date; year: string; closed: boolean; backed: boolean; shared: boolean; cancelled: string; total: string; invoices: string;
}

/** Active settlement journals that settled a cancelled invoice; shared = an invoice that is still valid is in it too. */
export const cancelledSettlementsSql = (): Prisma.Sql => Prisma.sql`
  SELECT je.id, je.entry_number AS number, je.date, fy.name AS year, fy.is_closed AS closed,
         EXISTS (SELECT 1 FROM stock_movements m WHERE m.journal_entry_id = je.id AND m.reference_type = ${LEGACY_COGS_SETTLE}
                  AND m.movement_type = 'Revaluation' AND m.is_cancelled = false) AS backed,
         bool_or(si.status <> 'Cancelled') AS shared,
         SUM(s.differential) FILTER (WHERE si.status = 'Cancelled')::text AS cancelled, SUM(s.differential)::text AS total,
         string_agg(DISTINCT si.invoice_number || ' (' || si.status::text || ')', ', ') AS invoices
    FROM cogs_backfill_settlements s
    JOIN cogs_backfill_queue q ON q.id = s.queue_id
    JOIN sales_invoices si ON si.id = q.sales_invoice_id
    JOIN journal_entries je ON je.id = s.journal_entry_id AND je.status = 'Submitted'
    JOIN fiscal_years fy ON fy.id = je.fiscal_year_id
   GROUP BY je.id, fy.id
  HAVING bool_or(si.status = 'Cancelled')
   ORDER BY je.date, je.entry_number`;

function queueCause(r: QueueRow, baselineDay: string | undefined): string {
  if (r.invoiceStatus === 'Cancelled') return OPEN_QUEUE_STATUSES.includes(r.status) ? 'cancelled-open' : 'cancelled-settled';
  return baselineDay !== undefined && businessDay(r.date) < baselineDay ? 'open-pre-baseline' : 'open-post-baseline';
}

const settleCause = (r: SettleJournalRow): string => {
  if (r.shared) return 'cancelled-jv-shared';
  if (r.closed) return 'cancelled-jv-closed-year';
  return r.backed ? 'cancelled-jv-backed' : 'cancelled-jv-unbacked';
};

export async function cogsQueue(tx: Tx): Promise<LegacyFinding[]> {
  const queue = await tx.$queryRaw<QueueRow[]>(cogsQueueSql());
  const baselines = await valuationBaselineDays(tx, [...new Set(queue.map((r) => r.itemId))]);
  const journals = await tx.$queryRaw<SettleJournalRow[]>(cancelledSettlementsSql());
  return [
    ...queue.map((r) => {
      const baseline = baselines.get(r.itemId);
      const atAverage = new Prisma.Decimal(r.average).sub(r.costAtSale).mul(r.pending);
      return finding(queueCause(r, baseline), {
        key: r.id, document: r.invoice, date: businessDay(r.date), fiscalYear: r.year, who: r.item, amount: atAverage.toFixed(2),
        detail: `Invoice ${r.invoiceStatus}, queue ${r.status}, ${r.pending} of ${r.original} pending, cost at sale ${r.costAtSale}, average now ${r.average}, `
          + `stock now ${r.stock}, value book from ${baseline ?? 'the first movement'}; amount = pending x (average now - cost at sale)`,
      });
    }),
    ...journals.map((r) => finding(settleCause(r), {
      key: r.id, document: r.number, date: businessDay(r.date), fiscalYear: r.year, amount: new Prisma.Decimal(r.cancelled).toFixed(2),
      detail: `settles ${r.invoices}; journal ${new Prisma.Decimal(r.total).toFixed(2)}, year ${r.closed ? 'closed' : 'open'}, `
        + `${r.backed ? 'with' : 'without'} a ${LEGACY_COGS_SETTLE} value row`,
    })),
  ];
}

/** sales-totals: one row per table with a CHECK of 8.V2. */
export async function salesTotals(tx: Tx): Promise<LegacyFinding[]> {
  const out: LegacyFinding[] = [];
  // Only the negative totals are read, and those do not depend on the PPh of an order.
  const totals = salesTotalsSql({ orderPph: false });
  for (const { table, name } of SALES_DOC_TOTAL_CONSTRAINTS) {
    const [row] = await tx.$queryRaw<{ n: number; amount: string | null; validated: boolean | null }[]>`
      SELECT COUNT(*)::int AS n, SUM(t.grand_total)::text AS amount,
             (SELECT c.convalidated FROM pg_constraint c WHERE c.conname = ${name} AND c.conrelid = to_regclass(${table}::text)) AS validated
        FROM ${Prisma.raw(table)} t
       WHERE t.id IN (SELECT f.key FROM (${totals}) f WHERE f.cause = 'negative-total')`;
    const { n, amount, validated } = row!;
    out.push(finding(validated === null ? 'constraint-missing' : validated ? 'validated' : 'not-validated', {
      key: table, document: name, count: n, amount: amount ?? '0.00', detail: 'active document(s) with a negative total',
    }));
  }
  return out;
}
