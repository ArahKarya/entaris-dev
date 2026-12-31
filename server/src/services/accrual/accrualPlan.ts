// Reads what a month should have accrued per delivery note and what keeps it from being accrued. Writes nothing.
import { Prisma } from '@prisma/client';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { openDeliveryQuantities } from '../deliveryBillingSync';
import { deliveryDays } from '../deliveryDays';
import { priceDeliveryLines, type PricedLine } from '../deliveryLinePricing';
import { ACTIVE_PAIR_SELECT, type AccrualLine, type ActivePair } from './accrualAmounts';
import { monthEnd, type AccrualScope } from './accrualMonths';

type Tx = Prisma.TransactionClient;

export interface NoteAccrual {
  deliveryOrderId: string;
  doNumber: string;
  customerName: string;
  expected: AccrualLine[];
  active: ActivePair[];
  /** Why the note cannot be accrued; `expected` is then empty. */
  problem: 'DO_PRICE_MISSING' | 'DO_VAT_MISSING' | null;
}

export interface NoteRef {
  id: string;
  doNumber: string;
}

const NOTE_SELECT = {
  id: true, doNumber: true, partyId: true, customer: { select: { name: true } },
  items: { select: { id: true, inventoryItemId: true, itemName: true, unit: true } },
} satisfies Prisma.DeliveryOrderSelect;
type Note = Prisma.DeliveryOrderGetPayload<{ select: typeof NOTE_SELECT }>;

/** A rest the note had at the end of `month`: still open now, or billed, returned or closed after it. */
const maybeOpenAt = (month: string): Prisma.Sql => {
  const after = startOfBusinessDay(addDays(monthEnd(month), 1));
  return Prisma.sql`(dn.billing_status IN ('Unbilled', 'Partial')
    OR EXISTS (SELECT 1 FROM delivery_order_items l JOIN sales_invoice_items s ON s.delivery_order_item_id = l.id JOIN sales_invoices i ON i.id = s.sales_invoice_id
                WHERE l.delivery_order_id = dn.id AND i.status <> 'Cancelled' AND i.date >= ${after})
    OR EXISTS (SELECT 1 FROM delivery_order_items l JOIN sales_return_items s ON s.delivery_order_item_id = l.id JOIN sales_returns r ON r.id = s.sales_return_id
                WHERE l.delivery_order_id = dn.id AND r.status <> 'Cancelled' AND r.date >= ${after})
    OR EXISTS (SELECT 1 FROM delivery_rest_closures c WHERE c.delivery_order_id = dn.id AND c.closed_day > ${monthEnd(month)}::date))`;
};

const SALES_NOTE = Prisma.sql`dn.status = 'Submitted' AND dn.note_type = 'SALES' AND dn.billing_status <> 'NotBillable'`;

/** The ids whose goods left in the accrued period: from the first day accrued notes may have up to the month end. */
async function deliveredIn(tx: Tx, ids: readonly string[], scope: AccrualScope, month: string): Promise<string[]> {
  const days = await deliveryDays(tx, ids);
  return ids.filter((id) => days.get(id)! >= scope.notesFrom && days.get(id)! <= monthEnd(month));
}

function accrualLines(note: Note, priced: readonly PricedLine[]): AccrualLine[] {
  const items = new Map(note.items.map((i) => [i.id, i]));
  return priced.map((p) => {
    const item = items.get(p.deliveryOrderItemId)!;
    return {
      partyId: note.partyId, deliveryOrderItemId: item.id, inventoryItemId: item.inventoryItemId, itemName: item.itemName, unit: item.unit,
      quantity: p.quantity, price: p.price!, priceSource: p.priceSource!, net: p.netAmount, vatBase: p.vatBase, vatPct: p.vatPct, vat: p.vatAmount,
      vatStatus: p.vatStatus, revenueAccountId: p.revenueAccountId!,
    };
  });
}

/** Every note that has, or should have, a pair in `month`; only `noteIds` when given. In id order. */
export async function planNotes(tx: Tx, scope: AccrualScope, month: string, noteIds?: readonly string[]): Promise<NoteAccrual[]> {
  const only = noteIds === undefined ? Prisma.empty : Prisma.sql`AND dn.id = ANY(${[...noteIds]}::text[])`;
  const candidates = (await tx.$queryRaw<{ id: string }[]>`
    SELECT dn.id FROM delivery_orders dn WHERE ${SALES_NOTE} AND ${maybeOpenAt(month)} ${only}`).map((r) => r.id);
  const pairs = await tx.deliveryAccrual.findMany({
    where: { month: new Date(`${month}-01T00:00:00.000Z`), status: 'Active', ...(noteIds && { deliveryOrderId: { in: [...noteIds] } }) },
    select: ACTIVE_PAIR_SELECT, orderBy: { seq: 'asc' },
  });
  const open = (await openDeliveryQuantities(tx, await deliveredIn(tx, candidates, scope, month), monthEnd(month))).filter((l) => l.open.gt(0));
  const noteOf = new Map(open.map((l) => [l.deliveryOrderItemId, l.deliveryOrderId]));
  const priced = await priceDeliveryLines(tx, open.map((l) => ({ deliveryOrderItemId: l.deliveryOrderItemId, quantity: l.open })), { upTo: monthEnd(month) });
  const notes = await tx.deliveryOrder.findMany({
    where: { id: { in: [...new Set([...noteOf.values(), ...pairs.map((p) => p.deliveryOrderId)])] } }, select: NOTE_SELECT, orderBy: { id: 'asc' },
  });
  return notes.map((note) => {
    const lines = priced.filter((p) => noteOf.get(p.deliveryOrderItemId) === note.id);
    const problem = lines.find((l) => l.problem === 'DO_PRICE_MISSING')?.problem ?? lines.find((l) => l.problem)?.problem ?? null;
    return {
      deliveryOrderId: note.id, doNumber: note.doNumber, customerName: note.customer.name, problem,
      expected: problem ? [] : accrualLines(note, lines), active: pairs.filter((p) => p.deliveryOrderId === note.id),
    };
  });
}

/**
 * The notes with a pair in force at the end of `month`: its own, or one of an earlier month whose reversal had to
 * move past it because the days in between are locked.
 */
export async function notesWithPair(tx: Tx, month: string): Promise<Set<string>> {
  const after = startOfBusinessDay(addDays(monthEnd(month), 1));
  const pairs = await tx.deliveryAccrual.findMany({
    where: { status: 'Active', accrualJournal: { date: { lt: after } }, reversalJournal: { date: { gte: after } } }, select: { deliveryOrderId: true },
  });
  return new Set(pairs.map((p) => p.deliveryOrderId));
}

/**
 * Notes delivered up to the month end whose cost is missing or dated after it: the month would show revenue
 * without its cost, so nothing of it is accrued. The cost of a note an old Invoice posted counts for what that
 * Invoice billed; a rest it left open has none.
 */
export async function notesWithoutCost(tx: Tx, scope: AccrualScope, month: string): Promise<NoteRef[]> {
  const after = startOfBusinessDay(addDays(monthEnd(month), 1));
  const rows = await tx.$queryRaw<{ id: string; do_number: string; undecided: boolean }[]>`
    SELECT dn.id, dn.do_number, (dn.cost_posted_by IS NOT DISTINCT FROM 'INVOICE' AND dn.cogs_journal_id IS NULL) AS undecided
      FROM delivery_orders dn LEFT JOIN journal_entries j ON j.id = dn.cogs_journal_id
     WHERE ${SALES_NOTE}
       AND (dn.cost_posted_by IS NULL OR j.date >= ${after} OR (dn.cost_posted_by = 'INVOICE' AND dn.cogs_journal_id IS NULL AND ${maybeOpenAt(month)}))
     ORDER BY dn.do_number`;
  const inPeriod = new Set(await deliveredIn(tx, rows.map((r) => r.id), scope, month));
  const undecided = rows.filter((r) => r.undecided && inPeriod.has(r.id)).map((r) => r.id);
  const withRest = new Set((await openDeliveryQuantities(tx, undecided, monthEnd(month))).filter((l) => l.open.gt(0)).map((l) => l.deliveryOrderId));
  return rows.filter((r) => inPeriod.has(r.id) && (!r.undecided || withRest.has(r.id))).map((r) => ({ id: r.id, doNumber: r.do_number }));
}
