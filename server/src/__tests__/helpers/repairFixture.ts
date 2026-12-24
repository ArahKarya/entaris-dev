import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { ReportLine } from './reportFixture';
import type { Tx } from './routeHarness';

/**
 * Old data as earlier versions left it, for the repair tests (plan step 11 §2.6): written with raw SQL,
 * because today's services refuse or never produce it. Use inside a rolled-back transaction only. Stored
 * account balances are not touched; compare balance changes, not totals. Old assets, guarantees and
 * employee advances come from registerFixture.ts.
 */
export interface LegacyBook {
  fyId: string;
  userId: string;
}

type Values = Record<string, string | number | boolean | null>;

const tag = () => randomUUID().slice(0, 8).toUpperCase();
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const DOCUMENT = { status: 'Submitted', updated_at: 'now' };

/** Inserts one row; columns that are not given keep their database default. Returns its id. */
export async function insertRow(tx: Tx, table: string, values: Values): Promise<string> {
  const row: Values = { id: randomUUID(), ...values };
  const columns = Object.keys(row).map((c) => `"${c}"`).join(', ');
  await tx.$executeRawUnsafe(
    `INSERT INTO "${table}" (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::"${table}", $1::jsonb)`, JSON.stringify(row),
  );
  return String(row.id);
}

/** Closes the fixture year the way the year close marks it, without its journal. */
export async function closeFixtureYear(tx: Tx, fyId: string): Promise<void> {
  await tx.$executeRaw`UPDATE fiscal_years SET is_closed = true, closed_at = now() WHERE id = ${fyId}`;
}

// ---- ledger ----

export interface LedgerInput {
  day: string;
  lines: readonly ReportLine[];
  /** Fiscal year stamped on the ledger row of each line, where it is not the book's. */
  ledgerFyIds?: readonly (string | undefined)[];
}

/** Active ledger rows of any reference: a document type (posted twice when the document has a journal too), or a journal that is gone. */
export async function legacyLedger(tx: Tx, book: LegacyBook, input: LedgerInput & { referenceType: string; referenceId: string }): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, l] of input.lines.entries()) {
    ids.push(await insertRow(tx, 'accounting_ledger_entries', {
      date: input.day, account_id: l.accountId, party_id: l.partyId ?? null, debit: money(l.debit ?? 0), credit: money(l.credit ?? 0),
      reference_type: input.referenceType, reference_id: input.referenceId, fiscal_year_id: input.ledgerFyIds?.[i] ?? book.fyId,
    }));
  }
  return ids;
}

export interface LegacyJournalInput extends LedgerInput {
  status?: 'Submitted' | 'Cancelled' | 'Draft';
  /** Lines the ledger rows are made of, where they differ from the journal; [] for a journal without ledger rows. */
  ledgerLines?: readonly ReportLine[];
  narration?: string;
  entryNumber?: string;
}

/**
 * A journal and its active ledger rows, whatever its status: Cancelled or Draft leaves ledger rows that
 * should not be there, `ledgerLines` a journal that differs from its ledger, `ledgerFyIds` a wrong year.
 */
export async function legacyJournal(tx: Tx, book: LegacyBook, input: LegacyJournalInput): Promise<{ id: string; entryNumber: string; ledgerIds: string[] }> {
  const entryNumber = input.entryNumber ?? `JV-LAMA-${tag()}`;
  const id = await insertRow(tx, 'journal_entries', {
    ...DOCUMENT, status: input.status ?? 'Submitted', entry_number: entryNumber, date: input.day, narration: input.narration ?? 'Jurnal lama uji',
    fiscal_year_id: book.fyId, created_by: book.userId,
  });
  for (const l of input.lines) {
    await insertRow(tx, 'journal_entry_accounts', {
      journal_entry_id: id, account_id: l.accountId, party_id: l.partyId ?? null, debit: money(l.debit ?? 0), credit: money(l.credit ?? 0),
    });
  }
  const ledgerIds = await legacyLedger(tx, book, { ...input, lines: input.ledgerLines ?? input.lines, referenceType: 'JournalEntry', referenceId: id });
  return { id, entryNumber, ledgerIds };
}

/** A cancelled journal whose ledger rows are active, neutralized by an active reversal: voiding it would reverse it twice. */
export async function reversedJournal(tx: Tx, book: LegacyBook, input: LedgerInput): Promise<{ id: string; reversalId: string }> {
  const { id, entryNumber } = await legacyJournal(tx, book, { ...input, status: 'Cancelled' });
  const swapped = input.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));
  const reversal = await legacyJournal(tx, book, { ...input, lines: swapped, entryNumber: `${entryNumber}-BALIK`, narration: `Pembalik ${entryNumber}` });
  await tx.$executeRaw`UPDATE journal_entries SET reversed_by_id = ${reversal.id} WHERE id = ${id}`;
  return { id, reversalId: reversal.id };
}

// ---- sales ----

interface InvoiceHeader { partyId: string; day: string; total: Decimal.Value; outstanding?: Decimal.Value; status?: string }

function salesInvoiceRow(tx: Tx, book: LegacyBook, input: InvoiceHeader): Promise<string> {
  return insertRow(tx, 'sales_invoices', {
    ...DOCUMENT, status: input.status ?? 'Submitted', invoice_number: `SI-LAMA-${tag()}`, date: input.day, party_id: input.partyId,
    grand_total: money(input.total), outstanding: money(input.outstanding ?? input.total), fiscal_year_id: book.fyId, created_by: book.userId,
  });
}

/** Active documents with a negative total, older than the NOT VALID check that refuses new ones. */
export async function negativeDocument(
  tx: Tx, book: LegacyBook, table: 'sales_invoices' | 'quotations' | 'sales_orders' | 'proforma_invoices', input: { partyId: string; day: string; total: number },
): Promise<string> {
  const name = `${table}_grand_total_nonneg_check`;
  const [{ def }] = await tx.$queryRaw<{ def: string }[]>`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ${name} AND conrelid = ${table}::regclass`;
  await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DROP CONSTRAINT "${name}"`);
  const numbers = { quotations: 'quotation_number', sales_orders: 'so_number', proforma_invoices: 'proforma_number' };
  const id = table === 'sales_invoices' ? await salesInvoiceRow(tx, book, { ...input, outstanding: 0 }) : await insertRow(tx, table, {
    updated_at: 'now', [numbers[table]]: `LAMA-${tag()}`, date: input.day, party_id: input.partyId, subtotal: money(input.total),
    grand_total: money(input.total), fiscal_year_id: book.fyId, created_by: book.userId, ...(table === 'sales_orders' ? {} : { valid_until: input.day }),
  });
  await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${def}`);
  return id;
}

/**
 * A note of two lines whose invoice bills only the first (before 8.S1): both lines left the stock at
 * `unitCost`, the journal carries receivable and COGS of the billed line only. Seed the stock first.
 */
export async function partlyBilledNote(tx: Tx, book: LegacyBook, input: {
  partyId: string; day: string; itemId: string; warehouseId: string; billedQty: number; unbilledQty: number; unitCost: number; rate: number;
  /** Item of the unbilled line, at the same unit cost; default the billed one. */
  unbilledItemId?: string;
  accounts: Record<'receivable' | 'revenue' | 'cogs' | 'inventory', string>;
}): Promise<{ deliveryOrderId: string; invoiceId: string; unbilledLineId: string; unbilledMovementId: string }> {
  const { partyId, day, itemId, warehouseId, accounts } = input;
  const total = input.billedQty * input.rate;
  const invoiceId = await salesInvoiceRow(tx, book, { partyId, day, total });
  const number = `SJ-LAMA-${tag()}`;
  const deliveryOrderId = await insertRow(tx, 'delivery_orders', {
    ...DOCUMENT, do_number: number, date: day, party_id: partyId, invoice_id: invoiceId, invoiced_at: day, fiscal_year_id: book.fyId, created_by: book.userId,
  });
  const line = async (quantity: number, lineItemId: string) => {
    const value = money(quantity * input.unitCost);
    const movementId = await insertRow(tx, 'stock_movements', {
      movement_number: `SM-LAMA-${tag()}`, date: day, item_id: lineItemId, warehouse_id: warehouseId, movement_type: 'Out', quantity, unit_cost: input.unitCost,
      total_value: value, value_delta: `-${value}`, reference_type: 'DeliveryOrder', reference_id: deliveryOrderId, reference_number: number,
      fiscal_year_id: book.fyId, created_by_id: book.userId, updated_at: 'now',
    });
    await tx.$executeRaw`UPDATE inventory_items SET current_stock = current_stock - ${quantity}, stock_value = stock_value - ${value}::numeric WHERE id = ${lineItemId}`;
    await tx.$executeRaw`UPDATE inventory_stocks SET current_stock = current_stock - ${quantity} WHERE item_id = ${lineItemId} AND warehouse_id = ${warehouseId}`;
    const lineId = await insertRow(tx, 'delivery_order_items', {
      delivery_order_id: deliveryOrderId, inventory_item_id: lineItemId, warehouse_id: warehouseId, item_name: 'Barang uji', quantity, unit: 'kg', stock_movement_id: movementId,
    });
    return { lineId, movementId };
  };
  const [billed, unbilled] = [await line(input.billedQty, itemId), await line(input.unbilledQty, input.unbilledItemId ?? itemId)];
  await insertRow(tx, 'sales_invoice_items', {
    sales_invoice_id: invoiceId, inventory_item_id: itemId, warehouse_id: warehouseId, delivery_order_item_id: billed.lineId, item_name: 'Barang uji',
    quantity: input.billedQty, unit: 'kg', rate: input.rate, amount: total, account_id: accounts.revenue,
  });
  const cost = input.billedQty * input.unitCost;
  await legacyJournal(tx, book, { day, lines: [
    { accountId: accounts.receivable, debit: total, partyId }, { accountId: accounts.revenue, credit: total },
    { accountId: accounts.cogs, debit: cost }, { accountId: accounts.inventory, credit: cost },
  ] });
  return { deliveryOrderId, invoiceId, unbilledLineId: unbilled.lineId, unbilledMovementId: unbilled.movementId };
}

/**
 * A row of the old deferred-COGS queue. `baselineDay` adds the item's ValuationBaseline (value 0), so the
 * sale lies before or after it; `settled` makes the row Settled by that journal.
 */
export async function legacyCogsQueue(tx: Tx, book: LegacyBook, input: {
  partyId: string; day: string; itemId: string; revenueAccountId: string; qty: number; costAtSale: number;
  invoiceStatus?: 'Submitted' | 'Cancelled'; baselineDay?: string; settled?: { journalId: string; costAtSettle: number };
}): Promise<{ queueId: string; invoiceId: string }> {
  const { day, itemId, qty, settled } = input;
  const invoiceId = await salesInvoiceRow(tx, book, { partyId: input.partyId, day, total: qty * input.costAtSale, status: input.invoiceStatus });
  const invoiceItemId = await insertRow(tx, 'sales_invoice_items', {
    sales_invoice_id: invoiceId, inventory_item_id: itemId, item_name: 'Barang uji', quantity: qty, unit: 'kg', rate: input.costAtSale,
    amount: money(qty * input.costAtSale), account_id: input.revenueAccountId,
  });
  if (input.baselineDay) {
    await insertRow(tx, 'stock_movements', {
      movement_number: `SM-VB-${tag()}`, date: input.baselineDay, item_id: itemId, movement_type: 'Revaluation', quantity: 0,
      reference_type: 'ValuationBaseline', fiscal_year_id: book.fyId, created_by_id: book.userId, updated_at: 'now',
    });
  }
  const queueId = await insertRow(tx, 'cogs_backfill_queue', {
    sales_invoice_id: invoiceId, sales_invoice_item_id: invoiceItemId, inventory_item_id: itemId, qty_original: qty, qty_pending: settled ? 0 : qty,
    cost_at_sale: input.costAtSale, status: settled ? 'Settled' : 'Pending', fiscal_year_id: book.fyId,
  });
  if (settled) {
    await insertRow(tx, 'cogs_backfill_settlements', {
      queue_id: queueId, qty_settled: qty, cost_at_settle: settled.costAtSettle, differential: money(qty * (settled.costAtSettle - input.costAtSale)),
      journal_entry_id: settled.journalId, trigger_source: 'PurchaseInvoice',
    });
  }
  return { queueId, invoiceId };
}

// ---- payments, returns, purchase revisions ----

interface PaymentRow { id?: string; type: 'Receive' | 'Pay' | 'CustomerDeposit'; partyId: string; accountId: string; day: string; amount: number; journalId?: string }

function paymentRow(tx: Tx, book: LegacyBook, input: PaymentRow): Promise<string> {
  return insertRow(tx, 'payments', {
    ...DOCUMENT, id: input.id ?? randomUUID(), payment_number: `PAY-LAMA-${tag()}`, date: input.day, payment_type: input.type, party_id: input.partyId, account_id: input.accountId,
    amount: money(input.amount), journal_entry_id: input.journalId ?? null, fiscal_year_id: book.fyId, created_by: book.userId,
  });
}

/** A Receive or Pay above its allocation, all of it posted to the receivable or payable (before 8.P3b). */
export async function overpaidPayment(tx: Tx, book: LegacyBook, input: Omit<PaymentRow, 'type' | 'journalId'> & {
  type: 'Receive' | 'Pay'; controlAccountId: string; allocated?: { invoiceId: string; amount: number };
}): Promise<{ paymentId: string; journalId: string }> {
  const { type, day, amount, allocated } = input;
  const [cash, control] = type === 'Receive' ? (['debit', 'credit'] as const) : (['credit', 'debit'] as const);
  const { id: journalId } = await legacyJournal(tx, book, {
    day, lines: [{ accountId: input.accountId, [cash]: amount }, { accountId: input.controlAccountId, [control]: amount, partyId: input.partyId }],
  });
  const paymentId = await paymentRow(tx, book, { ...input, journalId });
  if (allocated) {
    await insertRow(tx, 'payment_allocations', {
      payment_id: paymentId, invoice_type: type === 'Receive' ? 'SalesInvoice' : 'PurchaseInvoice', invoice_id: allocated.invoiceId,
      allocated_amount: money(allocated.amount), allocation_date: day,
    });
  }
  return { paymentId, journalId };
}

/**
 * A sales return that turned its whole amount into Customer credit without looking at the money received.
 * `creditAccountId` is the account its journal credited: Uang Muka Customer, or the receivable.
 */
export async function excessReturnCredit(tx: Tx, book: LegacyBook, input: {
  partyId: string; invoiceId: string; day: string; amount: number; cashAccountId: string; revenueAccountId: string; creditAccountId: string;
}): Promise<{ returnId: string; creditId: string; journalId: string }> {
  const { partyId, day, amount } = input;
  const number = `RN-LAMA-${tag()}`;
  const { id: journalId } = await legacyJournal(tx, book, {
    day, entryNumber: `JV-${number}`, lines: [{ accountId: input.revenueAccountId, debit: amount }, { accountId: input.creditAccountId, credit: amount, partyId }],
  });
  const creditId = await paymentRow(tx, book, { type: 'CustomerDeposit', partyId, accountId: input.cashAccountId, day, amount });
  await tx.$executeRaw`UPDATE parties SET customer_deposit_balance = customer_deposit_balance + ${amount} WHERE id = ${partyId}`;
  const returnId = await insertRow(tx, 'sales_returns', {
    return_number: number, date: day, party_id: partyId, sales_invoice_id: input.invoiceId, subtotal: money(amount), total_return: money(amount),
    credit_created_amount: money(amount), customer_deposit_id: creditId, fiscal_year_id: book.fyId, created_by: book.userId, updated_at: 'now',
  });
  return { returnId, creditId, journalId };
}

/**
 * A cancelled purchase invoice whose price revision journal is still active (DR inventory / CR payable, turned
 * around for a negative `delta`).
 * Each of `items` had its part of the amount (`delta` less `variance`) written over its receipt and into its
 * average, which the valuation baseline then took over; the rows are created now, so sell the goods after it.
 */
export async function activeRevisionOfCancelledInvoice(tx: Tx, book: LegacyBook, input: {
  partyId: string; day: string; total: number; delta: number; inventoryAccountId: string; payableAccountId: string;
  items?: readonly { itemId: string; receiptMovementId: string; delta: number }[];
  /** The part for goods already consumed at the revision, sent to 5.11. */
  variance?: { accountId: string; amount: number };
}): Promise<{ invoiceId: string; revisionId: string; journalId: string }> {
  const number = `PI-LAMA-${tag()}`;
  const invoiceId = await insertRow(tx, 'purchase_invoices', {
    ...DOCUMENT, status: 'Cancelled', invoice_number: number, date: input.day, party_id: input.partyId, grand_total: money(input.total + input.delta),
    outstanding: 0, fiscal_year_id: book.fyId, created_by: book.userId,
  });
  const created_at = new Date().toISOString();
  for (const { itemId, receiptMovementId, delta } of input.items ?? []) {
    await tx.$executeRaw`UPDATE stock_movements SET total_value = value_delta + ${delta}::numeric, unit_cost = (value_delta + ${delta}::numeric) / quantity WHERE id = ${receiptMovementId}`;
    const receipt = await tx.stockMovement.findUniqueOrThrow({ where: { id: receiptMovementId } });
    await insertRow(tx, 'purchase_invoice_items', {
      purchase_invoice_id: invoiceId, inventory_item_id: itemId, item_name: 'Barang uji', quantity: receipt.quantity.toFixed(3), unit: 'kg', rate: receipt.unitCost.toFixed(2),
      amount: receipt.totalValue.toFixed(2), account_id: input.inventoryAccountId,
    });
    await insertRow(tx, 'stock_movements', {
      movement_number: `SM-VB-${tag()}`, date: input.day, item_id: itemId, movement_type: 'Revaluation', quantity: 0, total_value: money(Math.abs(delta)), value_delta: money(delta),
      reference_type: 'ValuationBaseline', fiscal_year_id: book.fyId, created_by_id: book.userId, created_at, updated_at: 'now',
    });
    await tx.$executeRaw`UPDATE inventory_items SET stock_value = stock_value + ${delta}::numeric, average_cost = (stock_value + ${delta}::numeric) / current_stock WHERE id = ${itemId}`;
  }
  const { variance } = input;
  const line = (accountId: string, amount: number, partyId?: string) => ({ accountId, partyId, debit: Math.max(amount, 0), credit: Math.max(-amount, 0) });
  const { id: journalId } = await legacyJournal(tx, book, {
    day: input.day, narration: `Revisi harga ${number} (uji): harga lama`,
    lines: [
      line(input.inventoryAccountId, input.delta - (variance?.amount ?? 0)), ...(variance ? [line(variance.accountId, variance.amount)] : []),
      line(input.payableAccountId, -input.delta, input.partyId),
    ],
  });
  await tx.journalEntry.update({ where: { id: journalId }, data: { createdAt: new Date(created_at) } });
  const revisionId = await insertRow(tx, 'purchase_invoice_revisions', {
    purchase_invoice_id: invoiceId, seq: 1, journal_entry_id: journalId, reason: 'harga lama', total_delta: money(input.delta), is_legacy: true, created_by: book.userId,
  });
  return { invoiceId, revisionId, journalId };
}
