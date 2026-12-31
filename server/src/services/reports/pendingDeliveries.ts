// The Surat Jalan the dashboard shows as waiting for an Invoice: what the Invoice form offers too
// (isDeliveryOrderBillable). Quantities are what is left to bill (delivered less billed, returned before billing
// and closed), so a note drops off the list with its last Invoice; samples, donations and replacements are never
// on it, nor an old rest that waits for the transition decision.
import { Prisma } from '@prisma/client';
import { isDeliveryOrderBillable, openQuantity } from '../deliveryOrderBilling';
import { businessDayOf, businessToday, daysBetween } from '../../utils/businessDate';

const PENDING_LIMIT = 50;

export async function pendingDeliveries(db: Pick<Prisma.TransactionClient, 'deliveryOrder'>) {
  const notes = await db.deliveryOrder.findMany({
    where: { status: 'Submitted', billingStatus: { in: ['Unbilled', 'Partial'] } },
    select: {
      id: true, doNumber: true, date: true, billingStatus: true, costPostedBy: true, cogsJournalId: true,
      customer: { select: { id: true, name: true } },
      items: {
        select: {
          unit: true, inventoryItemId: true, quantity: true, qtyInvoiced: true, qtyReturnedUnbilled: true, qtyClosed: true,
          stockMovement: { select: { isCancelled: true, referenceType: true, referenceId: true } },
        },
      },
    },
    orderBy: [{ date: 'asc' }, { doNumber: 'asc' }],
  });
  const today = businessToday();
  return notes.filter(isDeliveryOrderBillable).slice(0, PENDING_LIMIT).map(({ id, doNumber, date, customer, items }) => {
    const open = items.map((line) => ({ unit: line.unit, left: openQuantity(line) })).filter((line) => line.left.gt(0));
    return {
      id, doNumber, date, customer,
      itemCount: open.length,
      totalQty: open.reduce((sum, line) => sum.plus(line.left.toString()), new Prisma.Decimal(0)).toNumber(),
      unit: open[0]?.unit ?? '',
      ageDays: Math.max(0, daysBetween(businessDayOf(date), today)),
    };
  });
}
