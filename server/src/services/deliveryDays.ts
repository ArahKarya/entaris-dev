import type { Prisma } from '@prisma/client';
import { businessDayOf } from '../utils/businessDate';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * The delivery day (YYYY-MM-DD) of each note: the day of its earliest active Out movement, or the note
 * date when it has none. Year and month rules use this day, never the note date: a split rest note is
 * dated today while its movement keeps the old day. The movement is the note's own, or for a note made
 * from an old Invoice the Invoice's one its line points at.
 */
export async function deliveryDays(db: Db, noteIds: readonly string[]): Promise<Map<string, string>> {
  if (noteIds.length === 0) return new Map();
  const rows = await db.$queryRaw<Array<{ id: string; date: Date }>>`
    SELECT dn.id, COALESCE(MIN(m.date), dn.date) AS date
      FROM delivery_orders dn
      LEFT JOIN delivery_order_items l ON l.delivery_order_id = dn.id
      LEFT JOIN stock_movements m ON m.movement_type = 'Out' AND NOT m.is_cancelled
           AND ((m.reference_type = 'DeliveryOrder' AND m.reference_id = dn.id) OR m.id = l.stock_movement_id)
     WHERE dn.id = ANY(${[...new Set(noteIds)]}::text[])
     GROUP BY dn.id`;
  return new Map(rows.map((r) => [r.id, businessDayOf(r.date)]));
}
