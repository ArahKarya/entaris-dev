import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { Tx } from './routeHarness';
import { insertRow, legacyJournal, type LegacyBook } from './repairFixture';

/**
 * Notes and Invoices as v4.2.5 left them, with the columns of step 12 filled the way migration
 * 20261231110000 fills them: a note moves stock and has no journal; the Invoice that bills it posts the
 * cost of its lines in `JV-COGS-<invoice>` on the Invoice date (`cost_posted_by = 'INVOICE'`). Written with
 * raw SQL, never through the live services, so the tests of old data keep meaning old data. Use inside a
 * rolled-back transaction only; stored account balances are not touched.
 */
export interface V425Accounts { receivable: string; revenue: string; cogs: string; inventory: string }

export interface V425NoteLine { id: string; itemId: string; warehouseId: string; qty: number; movementId: string }

const tag = () => randomUUID().slice(0, 8).toUpperCase();
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const DOCUMENT = { status: 'Submitted', updated_at: 'now' };

/** A note that waits to be billed: its goods left stock, its cost is still in the inventory account. */
export async function v425Note(tx: Tx, book: LegacyBook, input: {
  partyId: string; day: string; lines: readonly { itemId: string; warehouseId: string; qty: number; unitCost: number }[];
}): Promise<{ id: string; number: string; lines: V425NoteLine[] }> {
  const number = `SJ-LAMA-${tag()}`;
  const id = await insertRow(tx, 'delivery_orders', {
    ...DOCUMENT, do_number: number, date: input.day, party_id: input.partyId, fiscal_year_id: book.fyId, created_by: book.userId,
  });
  const lines: V425NoteLine[] = [];
  for (const { itemId, warehouseId, qty, unitCost } of input.lines) {
    const value = money(new Decimal(qty).times(unitCost));
    const movementId = await insertRow(tx, 'stock_movements', {
      movement_number: `SM-LAMA-${tag()}`, date: input.day, item_id: itemId, warehouse_id: warehouseId, movement_type: 'Out', quantity: qty, unit_cost: unitCost,
      total_value: value, value_delta: `-${value}`, reference_type: 'DeliveryOrder', reference_id: id, reference_number: number,
      fiscal_year_id: book.fyId, created_by_id: book.userId, updated_at: 'now',
    });
    await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock - ${qty}, stock_value = stock_value - ${value}::numeric WHERE id = ${itemId}`;
    await tx.$executeRaw`UPDATE inventory_stocks SET current_stock = current_stock - ${qty} WHERE item_id = ${itemId} AND warehouse_id = ${warehouseId}`;
    const lineId = await insertRow(tx, 'delivery_order_items', {
      delivery_order_id: id, inventory_item_id: itemId, warehouse_id: warehouseId, item_name: 'Barang uji', quantity: qty, unit: 'kg', stock_movement_id: movementId,
    });
    lines.push({ id: lineId, itemId, warehouseId, qty, movementId });
  }
  return { id, number, lines };
}

/**
 * The Invoice of a note, for the lines of `lineIds` (all by default) in full: `JV-<invoice>` and
 * `JV-COGS-<invoice>`, both on the Invoice date. Lines left out stay unbilled on a note that is linked.
 */
export async function v425Invoice(tx: Tx, book: LegacyBook, input: {
  partyId: string; day: string; deliveryOrderId: string; rate: number; accounts: V425Accounts; lineIds?: readonly string[];
}): Promise<{ id: string; number: string; cost: Decimal }> {
  const { partyId, day, deliveryOrderId, rate, accounts } = input;
  const all = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId }, include: { stockMovement: true }, orderBy: { id: 'asc' } });
  const billed = input.lineIds ? all.filter((l) => input.lineIds?.includes(l.id)) : all;
  const total = billed.reduce((sum, l) => sum.plus(new Decimal(l.quantity.toString()).times(rate)), new Decimal(0));
  const cost = billed.reduce((sum, l) => sum.minus(l.stockMovement?.valueDelta.toString() ?? 0), new Decimal(0));

  const number = `SI-LAMA-${tag()}`;
  const id = await insertRow(tx, 'sales_invoices', {
    ...DOCUMENT, invoice_number: number, date: day, party_id: partyId, grand_total: money(total), outstanding: money(total),
    fiscal_year_id: book.fyId, created_by: book.userId,
  });
  for (const line of billed) {
    await insertRow(tx, 'sales_invoice_items', {
      sales_invoice_id: id, inventory_item_id: line.inventoryItemId, warehouse_id: line.warehouseId, delivery_order_item_id: line.id, item_name: line.itemName,
      quantity: line.quantity.toString(), unit: line.unit, rate, amount: money(new Decimal(line.quantity.toString()).times(rate)), account_id: accounts.revenue,
    });
    await tx.$executeRaw`UPDATE delivery_order_items SET qty_invoiced = quantity WHERE id = ${line.id}`;
  }
  await tx.$executeRaw`
    UPDATE delivery_orders SET invoice_id = ${id}, invoiced_at = ${day}::timestamp, cost_posted_by = 'INVOICE',
           billing_status = ${billed.length === all.length ? 'Billed' : 'Partial'} WHERE id = ${deliveryOrderId}`;

  await legacyJournal(tx, book, {
    entryNumber: `JV-${number}`, day, lines: [{ accountId: accounts.receivable, debit: total, partyId }, { accountId: accounts.revenue, credit: total }],
  });
  await legacyJournal(tx, book, {
    entryNumber: `JV-COGS-${number}`, day, lines: [{ accountId: accounts.cogs, debit: cost }, { accountId: accounts.inventory, credit: cost }],
  });
  return { id, number, cost };
}

/** A note of two lines of which the Invoice billed one (older than the rule that a note is billed whole). */
export async function partlyBilledNote(tx: Tx, book: LegacyBook, input: {
  partyId: string; day: string; itemId: string; warehouseId: string; billedQty: number; unbilledQty: number; unitCost: number; rate: number;
  /** Item of the unbilled line, at the same unit cost; default the billed one. */
  unbilledItemId?: string;
  accounts: V425Accounts;
}): Promise<{ deliveryOrderId: string; invoiceId: string; unbilledLineId: string; unbilledMovementId: string }> {
  const { partyId, day, itemId, warehouseId, unitCost, rate, accounts } = input;
  const note = await v425Note(tx, book, { partyId, day, lines: [
    { itemId, warehouseId, qty: input.billedQty, unitCost }, { itemId: input.unbilledItemId ?? itemId, warehouseId, qty: input.unbilledQty, unitCost },
  ] });
  const [billed, unbilled] = note.lines;
  const invoice = await v425Invoice(tx, book, { partyId, day, deliveryOrderId: note.id, rate, accounts, lineIds: [billed.id] });
  return { deliveryOrderId: note.id, invoiceId: invoice.id, unbilledLineId: unbilled.id, unbilledMovementId: unbilled.movementId };
}
