// Revenue of the month-end accrual as the sales reports count it (step 12, plan sections 1.4 and 1.5).
//
// A delivery note posts its cost when the goods leave; what is not billed at the end of the month is
// accrued as revenue on the last day and reversed on the first day after. An active pair adds its lines
// on the date of its accrual journal and takes them off on the date of its reversal journal, so an item
// has its revenue and its cost in the same month. A voided pair has no journal in the books.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;
interface Range { gte: Date; lt: Date }

export interface AccruedItemRow {
  item_id: string;
  quantity: Prisma.Decimal | string;
  revenue: Prisma.Decimal | string;
}

/** Each active pair once per journal in the range: `sign` 1 for the accrual, -1 for its reversal. */
const pairsInRange = (r: Range) => Prisma.sql`(
  SELECT a.id, a.net, side.sign
    FROM delivery_accruals a
    CROSS JOIN LATERAL (VALUES (1, a.accrual_journal_id), (-1, a.reversal_journal_id)) side (sign, journal_id)
    JOIN journal_entries je ON je.id = side.journal_id
   WHERE a.status = 'Active' AND je.date >= ${r.gte} AND je.date < ${r.lt})`;

/** Quantity and net revenue the accrual adds to each item in the range; items it leaves at 0 are not listed. */
export function accruedItemRows(db: Db, r: Range): Promise<AccruedItemRow[]> {
  return db.$queryRaw<AccruedItemRow[]>`
    SELECT l.inventory_item_id AS item_id, SUM(p.sign * l.quantity) AS quantity, SUM(p.sign * l.net_amount) AS revenue
      FROM ${pairsInRange(r)} p
      JOIN delivery_accrual_lines l ON l.accrual_id = p.id
     WHERE l.inventory_item_id IS NOT NULL
     GROUP BY l.inventory_item_id
    HAVING SUM(p.sign * l.quantity) <> 0 OR SUM(p.sign * l.net_amount) <> 0`;
}

/** Net revenue of the accrual journals in the range, service lines included. */
export async function accruedRevenueInRange(db: Db, r: Range): Promise<Decimal> {
  const rows = await db.$queryRaw<Array<{ net: Prisma.Decimal | null }>>`SELECT SUM(p.sign * p.net) AS net FROM ${pairsInRange(r)} p`;
  return new Decimal(rows[0]?.net?.toString() ?? 0);
}

/** First day (YYYY-MM-DD) that is accrued: before it revenue follows the Invoice date. Null while the accrual is off. */
export async function accrualStartDay(db: Db): Promise<string | null> {
  const rows = await db.$queryRaw<Array<{ day: string | null }>>`
    SELECT to_char(date_trunc('month', delivery_accrual_from), 'YYYY-MM-DD') AS day FROM company_settings WHERE slug = 'default'`;
  return rows[0]?.day ?? null;
}
