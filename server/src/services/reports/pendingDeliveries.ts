// The Surat Jalan the dashboard shows as waiting for an Invoice: Submitted, not billed or billed in part.
// Quantities are what is left to bill (delivered less billed, returned before billing and closed), so a note
// drops off the list with its last Invoice; samples, donations and replacements are never on it.
import { Prisma } from '@prisma/client';
import { openQuantity } from '../deliveryOrderBilling';
import { businessDayOf, businessToday, daysBetween } from '../../utils/businessDate';

const PENDING_LIMIT = 50;

export async function pendingDeliveries(db: Pick<Prisma.TransactionClient, 'deliveryOrder'>) {
  const rows = await db.deliveryOrder.findMany({
    where: { status: 'Submitted', billingStatus: { in: ['Unbilled', 'Partial'] } },
    select: {
      id: true, doNumber: true, date: true, customer: { select: { id: true, name: true } },
      items: { select: { unit: true, quantity: true, qtyInvoiced: true, qtyReturnedUnbilled: true, qtyClosed: true } },
    },
    orderBy: [{ date: 'asc' }, { doNumber: 'asc' }],
    take: PENDING_LIMIT,
  });
  const today = businessToday();
  return rows.map(({ items, ...note }) => {
    const open = items.map((line) => ({ unit: line.unit, left: openQuantity(line) })).filter((line) => line.left.gt(0));
    return {
      ...note,
      itemCount: open.length,
      totalQty: open.reduce((sum, line) => sum.plus(line.left.toString()), new Prisma.Decimal(0)).toNumber(),
      unit: open[0]?.unit ?? '',
      ageDays: Math.max(0, daysBetween(businessDayOf(note.date), today)),
    };
  });
}
