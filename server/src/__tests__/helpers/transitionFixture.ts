import { expect } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from './ledgerInvariant';
import { createFiscalYear } from './periodFixture';
import { insertRow, legacyJournal, type LegacyBook } from './repairFixture';
import { runRepairInTx, type Decisions } from './repairRun';
import type { Tx } from './routeHarness';
import { createSalesFlowWorld, receiveStock, type SalesFlowWorld } from './salesFlowFixture';
import { v425Invoice, v425Note, type V425Accounts } from './v425SalesFixture';

/**
 * Three fiscal years as an upgrade in January of the last one finds them: `P` closed past its deadline, `T` the
 * transition year, still open, and `N` the year of the run. Old notes at Rp 1.000 per kg from a receipt in `P`.
 */
export const COST = 1000;

export interface TransitionWorld extends SalesFlowWorld {
  P: number; T: number; N: number;
  now: Date;
  retained: string;
  sales: V425Accounts;
  prevFyId: string;
}

export const bookOn = (w: TransitionWorld, day: string): LegacyBook =>
  ({ userId: w.userId, fyId: day < `${w.T}` ? w.prevFyId : day < `${w.N}` ? w.fyId : w.nextFyId! });

class Rollback extends Error {}

export async function inTransitionWorld(prisma: PrismaClient, state: { tx: Tx | null }, year: number, fn: (tx: Tx, w: TransitionWorld) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createSalesFlowWorld(tx, year, { nextYear: true });
      const prev = await createFiscalYear(tx, { year: year - 1 });
      await tx.companySettings.updateMany({ where: { slug: 'default' }, data: { deliveryAccrualFrom: null } });
      await receiveStock(tx, base, { warehouseId: base.warehouseA.id, qty: 1000, avg: COST, day: `${year - 1}-01-05` });
      const [ar, revenue, retained] = [await mappedAccount(tx, 'AR'), await mappedAccount(tx, 'SALES'), await mappedAccount(tx, 'RETAINED_EARNINGS')];
      const w: TransitionWorld = {
        ...base, P: year - 1, T: year, N: year + 1, now: new Date(`${year + 1}-01-20T03:00:00Z`), retained: retained.id, prevFyId: prev.id,
        sales: { receivable: ar.id, revenue: revenue.id, cogs: base.accounts.cogs.id, inventory: base.accounts.inventory.id },
      };
      await fn(tx, w);
      await assertLedgerInvariant(tx, [w.item.id]);
      throw new Rollback();
    }, { timeout: 180_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

/** A note as v4.2.5 left it, one line per quantity, not billed. */
export const oldNote = (tx: Tx, w: TransitionWorld, day: string, ...quantities: number[]) => v425Note(tx, bookOn(w, day), {
  partyId: w.customer.id, day, lines: quantities.map((qty) => ({ itemId: w.item.id, warehouseId: w.warehouseA.id, qty, unitCost: COST })),
});

export const oldBill = (tx: Tx, w: TransitionWorld, day: string, deliveryOrderId: string, lineIds?: string[]) =>
  v425Invoice(tx, bookOn(w, day), { partyId: w.customer.id, day, deliveryOrderId, rate: 2000, accounts: w.sales, lineIds });

/** One old Invoice for several notes: its cost journal holds the cost of all of them. */
export async function oldBillOfNotes(tx: Tx, w: TransitionWorld, day: string, notes: readonly { id: string; lines: readonly { id: string; qty: number }[] }[]) {
  const [first, ...others] = notes;
  const invoice = await oldBill(tx, w, day, first.id);
  let cost = invoice.cost;
  for (const note of others) {
    for (const line of note.lines) {
      await insertRow(tx, 'sales_invoice_items', {
        sales_invoice_id: invoice.id, inventory_item_id: w.item.id, warehouse_id: w.warehouseA.id, delivery_order_item_id: line.id, item_name: 'Barang uji', quantity: line.qty, unit: 'kg',
        rate: 2000, amount: line.qty * 2000, account_id: w.sales.revenue,
      });
      await tx.$executeRaw`UPDATE delivery_order_items SET qty_invoiced = quantity WHERE id = ${line.id}`;
      cost = cost.plus(line.qty * COST);
    }
    await tx.$executeRaw`UPDATE delivery_orders SET invoice_id = ${invoice.id}, invoiced_at = ${day}::timestamp, cost_posted_by = 'INVOICE', billing_status = 'Billed' WHERE id = ${note.id}`;
  }
  const more = cost.minus(invoice.cost).toFixed(2);
  await legacyJournal(tx, bookOn(w, day), {
    entryNumber: `JV-COGS-${invoice.number}-2`, day, lines: [{ accountId: w.sales.cogs, debit: more }, { accountId: w.sales.inventory, credit: more }],
  });
  return { ...invoice, cost };
}

/** Cancels an old Invoice the way v4.2.5 did: status and journals off, the note free again; its lines stay on the Invoice. */
export async function cancelOldBill(tx: Tx, invoice: { id: string; number: string }, noteId: string): Promise<void> {
  const numbers = [`JV-${invoice.number}`, `JV-COGS-${invoice.number}`];
  await tx.$executeRaw`UPDATE sales_invoices SET status = 'Cancelled' WHERE id = ${invoice.id}`;
  await tx.$executeRaw`UPDATE accounting_ledger_entries SET is_cancelled = true
                        WHERE reference_type = 'JournalEntry' AND reference_id IN (SELECT id FROM journal_entries WHERE entry_number = ANY(${numbers}::text[]))`;
  await tx.$executeRaw`UPDATE journal_entries SET status = 'Cancelled' WHERE entry_number = ANY(${numbers}::text[])`;
  await tx.$executeRaw`UPDATE delivery_order_items SET qty_invoiced = 0 WHERE delivery_order_id = ${noteId}`;
  await tx.$executeRaw`UPDATE delivery_orders SET invoice_id = NULL, invoiced_at = NULL, cost_posted_by = NULL, billing_status = 'Unbilled' WHERE id = ${noteId}`;
}

/** Cancels a waiting note the way v4.2.5 did: the stock-out is off, the goods are back. */
export async function cancelOldNote(tx: Tx, w: TransitionWorld, noteId: string, qty: number): Promise<void> {
  await tx.$executeRaw`UPDATE stock_movements SET is_cancelled = true WHERE reference_type = 'DeliveryOrder' AND reference_id = ${noteId}`;
  await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock + ${qty}, stock_value = stock_value + ${qty * COST}::numeric WHERE id = ${w.item.id}`;
  await tx.$executeRaw`UPDATE inventory_stocks SET current_stock = current_stock + ${qty} WHERE item_id = ${w.item.id} AND warehouse_id = ${w.warehouseA.id}`;
  await tx.$executeRaw`UPDATE delivery_orders SET status = 'Cancelled', cancelled_at = now() WHERE id = ${noteId}`;
}

/** The value row an old edit left on a waiting note, with the journal it posted: already in the ledger. */
export async function trueUpOfEdit(tx: Tx, w: TransitionWorld, note: { id: string; number: string }, day: string, value: number): Promise<void> {
  const journal = await legacyJournal(tx, bookOn(w, day), { day, lines: [{ accountId: w.sales.cogs, debit: value }, { accountId: w.sales.inventory, credit: value }] });
  await insertRow(tx, 'stock_movements', {
    movement_number: `SM-TU-${note.id.slice(0, 8)}`, date: day, item_id: w.item.id, movement_type: 'Revaluation', quantity: 0, value_delta: -value, reference_type: 'DeliveryOrder',
    reference_id: note.id, reference_number: note.number, journal_entry_id: journal.id, fiscal_year_id: bookOn(w, day).fyId, created_by_id: w.userId, updated_at: 'now',
  });
  await tx.$executeRaw`UPDATE inventory_items SET stock_value = stock_value - ${value}, average_cost = round((stock_value - ${value}) / current_stock, 6) WHERE id = ${w.item.id}`;
}

/** The inventory account of the world, as the report splits it: today, or before `asOf` (YYYY-MM-DD). */
export async function inventoryGap(tx: Tx, w: TransitionWorld, asOf?: string) {
  const { accounts: [a] } = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id], ...(asOf ? { asOf: new Date(asOf) } : {}) });
  return { difference: a.difference.minus(a.doLeftOut).toNumber(), doUninvoiced: a.doUninvoiced.toNumber(), doLeftOut: a.doLeftOut.toNumber(), glMinusBook: a.gl.minus(a.bookValue).toNumber() };
}

/** The active cost journals of a note: day, fiscal year and amounts per account. */
export async function costJournalsOf(tx: Tx, noteId: string) {
  const journals = await tx.journalEntry.findMany({ where: { sourceKey: `DELIVERY_COST:${noteId}`, status: 'Submitted' }, include: { items: true }, orderBy: { date: 'asc' } });
  return journals.map((j) => ({
    day: j.date.toISOString().slice(0, 10), fyId: j.fiscalYearId,
    lines: Object.fromEntries(j.items.map((i) => [i.accountId, new Decimal(i.debit.toString()).minus(i.credit.toString()).toNumber()])),
  }));
}

/** Dry run and apply; returns the rows the plan offered. */
export async function repair(tx: Tx, script: RepairScript, now: Date, decisions: Decisions = {}) {
  const approved = await runRepairInTx(script, { mode: 'dry-run', now, decisions }, tx);
  const run = await runRepairInTx(script, { mode: 'apply', now, approved }, tx);
  expect(run.runId).toBeTruthy();
  return { rows: approved.plan.rows, effective: approved.effective, runId: run.runId };
}
