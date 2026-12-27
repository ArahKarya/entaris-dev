/**
 * What a Sales Order hands to the Invoice of its delivery notes (UI audit finding 5): its PPN rate and
 * the part of its header discount and other charges that belongs to the goods delivered. PPh is per line
 * and comes with the note's line (salesOrderItem.pphPct of GET /delivery-orders/pending). The invoice
 * form fills these in (client mirror: components/sales-a/sales-order-share.ts); nothing here posts.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { lineAmount } from './salesDocTotals';

type Db = Pick<Prisma.TransactionClient, 'salesOrder' | 'deliveryOrder'>;

export interface OrderBilling {
  id: string;
  soNumber: string;
  customerRefNo: string | null;
  subtotal: number;
  taxPct: number;
  potongan: number;
  biayaLain: number;
  grandTotal: number;
  /** Value at the order's prices of its notes already on an active invoice. */
  billedAmount: number;
  /** Header discount and other charges of those invoices, the part of this order. */
  billedPotongan: number;
  billedBiayaLain: number;
}

export interface BillingShare {
  taxPct: number;
  potongan: number;
  biayaLain: number;
}

interface NoteLine {
  quantity: Decimal.Value | { toString(): string };
  salesOrderItem?: { rate: Prisma.Decimal; discount: Prisma.Decimal } | null;
}

/** Value of note lines at the prices of their Sales Order; a line without an order line has none. */
export function noteValueAtOrderPrice(lines: readonly NoteLine[]): Decimal {
  return lines.reduce(
    (sum, l) => (l.salesOrderItem
      ? sum.plus(lineAmount(l.quantity.toString(), l.salesOrderItem.rate.toString(), l.salesOrderItem.discount.toString()))
      : sum),
    new Decimal(0),
  );
}

/** The part of `total` that belongs to the first `amount` of the order, in whole rupiah; all of it once the order is billed. */
function shareUpTo(total: Decimal, subtotal: Decimal, amount: Decimal): Decimal {
  if (subtotal.lte(0) || amount.lte(0)) return new Decimal(0);
  return amount.gte(subtotal) ? total : total.times(amount).div(subtotal).round();
}

/**
 * Part of a header amount for goods worth `amount`, after `billed` of the order was invoiced: the parts
 * of all deliveries add up to `total`, however they are rounded, and never go past it, also when more is
 * delivered than ordered or earlier invoices already took more than their part (`taken`).
 */
export function headerShare(total: Decimal.Value, subtotal: Decimal.Value, billed: Decimal.Value, amount: Decimal.Value, taken: Decimal.Value): Decimal {
  const [t, s, before] = [new Decimal(total), new Decimal(subtotal), new Decimal(billed)];
  const share = shareUpTo(t, s, before.plus(amount)).minus(shareUpTo(t, s, before));
  const left = t.minus(taken);
  if (t.isNegative()) return Decimal.min(Decimal.max(share, left), 0);
  return Decimal.max(Decimal.min(share, left), 0);
}

/** What an invoice of these notes only would take from the order. */
export function billingShareOf(order: OrderBilling, lines: readonly NoteLine[]): BillingShare {
  const amount = noteValueAtOrderPrice(lines);
  return {
    taxPct: order.taxPct,
    potongan: headerShare(order.potongan, order.subtotal, order.billedAmount, amount, order.billedPotongan).toNumber(),
    biayaLain: headerShare(order.biayaLain, order.subtotal, order.billedAmount, amount, order.billedBiayaLain).toNumber(),
  };
}

interface Billed {
  amount: Decimal;
  potongan: Decimal;
  biayaLain: Decimal;
}

/** Per order: what active invoices already billed. An invoice of several orders counts for each by the value of its notes. */
async function billedPerOrder(db: Db, orderIds: readonly string[]): Promise<Map<string, Billed>> {
  const billedNotes = { invoiceId: { not: null }, status: { not: 'Cancelled' as const }, invoice: { is: { status: { not: 'Cancelled' as const } } } };
  const own = await db.deliveryOrder.findMany({ where: { ...billedNotes, salesOrderId: { in: [...orderIds] } }, select: { invoiceId: true } });
  const invoiceIds = [...new Set(own.map((n) => n.invoiceId!))];
  const notes = invoiceIds.length === 0 ? [] : await db.deliveryOrder.findMany({
    where: { ...billedNotes, invoiceId: { in: invoiceIds } },
    select: {
      salesOrderId: true, invoiceId: true,
      invoice: { select: { potongan: true, biayaLain: true } },
      items: { select: { quantity: true, salesOrderItem: { select: { rate: true, discount: true } } } },
    },
  });
  const valued = notes.map((n) => ({ ...n, value: noteValueAtOrderPrice(n.items) }));
  const invoiceValue = new Map(invoiceIds.map((id) => [
    id, valued.filter((n) => n.invoiceId === id).reduce((s, n) => s.plus(n.value), new Decimal(0)),
  ]));
  return new Map(orderIds.map((orderId) => [
    orderId,
    valued.filter((n) => n.salesOrderId === orderId).reduce<Billed>((sum, n) => {
      const all = invoiceValue.get(n.invoiceId!)!;
      const part = all.gt(0) ? n.value.div(all) : new Decimal(0);
      return {
        amount: sum.amount.plus(n.value),
        potongan: sum.potongan.plus(part.times(n.invoice!.potongan.toString())),
        biayaLain: sum.biayaLain.plus(part.times(n.invoice!.biayaLain.toString())),
      };
    }, { amount: new Decimal(0), potongan: new Decimal(0), biayaLain: new Decimal(0) }),
  ]));
}

/** The Sales Orders of delivery notes to bill, with what is already billed of them. */
export async function loadOrderBilling(db: Db, orderIds: readonly (string | null)[]): Promise<Map<string, OrderBilling>> {
  const ids = [...new Set(orderIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const [orders, billed] = await Promise.all([
    db.salesOrder.findMany({
      where: { id: { in: ids } },
      select: { id: true, soNumber: true, customerRefNo: true, subtotal: true, taxPct: true, potongan: true, biayaLain: true, grandTotal: true },
    }),
    billedPerOrder(db, ids),
  ]);
  return new Map(orders.map((o) => {
    const b = billed.get(o.id)!;
    return [o.id, {
      id: o.id, soNumber: o.soNumber, customerRefNo: o.customerRefNo,
      subtotal: Number(o.subtotal), taxPct: Number(o.taxPct), potongan: Number(o.potongan), biayaLain: Number(o.biayaLain), grandTotal: Number(o.grandTotal),
      billedAmount: b.amount.toNumber(), billedPotongan: b.potongan.toDecimalPlaces(2).toNumber(), billedBiayaLain: b.biayaLain.toDecimalPlaces(2).toNumber(),
    }];
  }));
}
