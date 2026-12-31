/** Surat Jalan a return can name because no Invoice bills their goods yet, and what is left of their lines. */
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { prisma } from '../lib/prisma';
import { firstString, parseListPaging } from '../utils/listQuery';
import { openQuantity } from './deliveryOrderBilling';

type Db = Prisma.TransactionClient | typeof prisma;

export interface DeliveryReturnSource {
  id: string;
  number: string;
  date: Date;
  /** An Invoice row has its status here (services/returnSources.ts). */
  status: null;
  noteType: string;
  party: { id: string; name: string };
}

/** Same rules as the return itself (salesReturnDeliveryPlan.ts): not released, no undecided old rest, something left. */
const RETURNABLE = Prisma.sql`
  dn.status = 'Submitted'
  AND NOT (dn.note_type = 'SALES' AND dn.billing_status = 'NotBillable')
  AND (dn.cost_posted_by IS DISTINCT FROM 'INVOICE' OR dn.cogs_journal_id IS NOT NULL)
  AND EXISTS (SELECT 1 FROM delivery_order_items l
               WHERE l.delivery_order_id = dn.id AND l.quantity > l.qty_invoiced + l.qty_returned_unbilled + l.qty_closed)`;

const likeText = (text: string): string => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** GET /sales-returns/invoices?source=delivery. */
export async function deliveryReturnSources(
  db: Db, query: Record<string, unknown>,
): Promise<{ data: DeliveryReturnSource[]; total: number; page: number; limit: number }> {
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
  const search = firstString(query.search);
  const from = Prisma.sql`
    FROM delivery_orders dn JOIN parties p ON p.id = dn.party_id
   WHERE ${RETURNABLE} ${search ? Prisma.sql`AND (dn.do_number ILIKE ${likeText(search)} OR p.name ILIKE ${likeText(search)})` : Prisma.empty}`;
  const [rows, [count]] = await Promise.all([
    db.$queryRaw<{ id: string; number: string; date: Date; note_type: string; party_id: string; party_name: string }[]>`
      SELECT dn.id, dn.do_number AS number, dn.date, dn.note_type, p.id AS party_id, p.name AS party_name ${from}
       ORDER BY dn.date DESC, dn.do_number DESC OFFSET ${skip} LIMIT ${limit}`,
    db.$queryRaw<{ total: number }[]>`SELECT COUNT(*)::int AS total ${from}`,
  ]);
  return {
    data: rows.map((r) => ({ id: r.id, number: r.number, date: r.date, status: null, noteType: r.note_type, party: { id: r.party_id, name: r.party_name } })),
    total: count.total, page, limit,
  };
}

/** GET /sales-returns/eligible-delivery/:deliveryOrderId; null when there is no such note. */
export async function deliveryReturnEligible(db: Db, noteId: string) {
  const note = await db.deliveryOrder.findUnique({
    where: { id: noteId },
    select: {
      id: true, doNumber: true, date: true, status: true, noteType: true, billingStatus: true,
      customer: { select: { id: true, name: true } },
      items: {
        orderBy: { id: 'asc' },
        select: {
          id: true, itemName: true, inventoryItemId: true, warehouseId: true, unit: true, quantity: true,
          qtyInvoiced: true, qtyReturnedUnbilled: true, qtyClosed: true, warehouse: { select: { name: true } },
        },
      },
    },
  });
  if (!note) return null;
  const { items, ...deliveryOrder } = note;
  return {
    deliveryOrder,
    lines: items.map((l) => ({
      deliveryOrderItemId: l.id, itemName: l.itemName, inventoryItemId: l.inventoryItemId, isInventory: !!l.inventoryItemId,
      warehouseId: l.warehouseId, warehouseName: l.warehouse?.name ?? null, unit: l.unit,
      quantity: Number(l.quantity), billed: Number(l.qtyInvoiced), alreadyReturned: Number(l.qtyReturnedUnbilled), closed: Number(l.qtyClosed),
      remaining: Decimal.max(openQuantity(l), 0).toNumber(),
    })),
  };
}
