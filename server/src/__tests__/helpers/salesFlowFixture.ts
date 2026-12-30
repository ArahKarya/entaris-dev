import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { systemAccounts } from '../../services/systemAccounts';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitSalesInvoiceInTx, type SubmitSalesInvoiceInput } from '../../services/salesInvoiceSubmit';
import { createDeliveryOrderFromInvoiceInTx } from '../../services/deliveryOrderFromInvoice';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { createFiscalYear, ensureOpenYear } from './periodFixture';

type Tx = Prisma.TransactionClient;

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

export interface SalesFlowWorld {
  year: number;
  fyId: string;
  /** The open year after it, with `nextYear`. */
  nextFyId: string | null;
  userId: string;
  warehouseA: { id: string };
  warehouseB: { id: string };
  customer: { id: string };
  supplier: { id: string };
  /** Leaf accounts: the item's inventory account, COGS (mapped to the role inside the tx), and a
   *  counter account for the journals a test writes by hand (a stand-in for Hutang Belum Ditagih). */
  accounts: { inventory: { id: string }; cogs: { id: string }; receiptOffset: { id: string } };
  item: { id: string; name: string };
}

async function leaf(tx: Tx, label: string, type: 'ASSET' | 'EXPENSE' | 'LIABILITY') {
  return tx.account.create({
    data: { name: `IT-SF ${label}`, accountNumber: `IT-SF-${label}-${tag()}`, accountType: type, rootType: type },
  });
}

/**
 * Self-contained sales-flow fixture, built inside a rollback transaction: a fiscal year, two
 * warehouses, a customer, a Supplier, an item on its own leaf inventory account, and a leaf COGS account mapped
 * to the COGS role (a database may map COGS to a group account, which posting refuses). Invalidate
 * the system-account cache again once the transaction has rolled back. `nextYear` opens the year after
 * it too, for a note billed, returned or cancelled across the year end.
 */
export async function createSalesFlowWorld(tx: Tx, year: number, { nextYear = false }: { nextYear?: boolean } = {}): Promise<SalesFlowWorld> {
  const fy = await createFiscalYear(tx, { year });
  const next = nextYear ? await ensureOpenYear(tx, year + 1) : null;
  const user = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const t = tag();
  const [inventory, cogs, receiptOffset] = [await leaf(tx, 'INV', 'ASSET'), await leaf(tx, 'COGS', 'EXPENSE'), await leaf(tx, 'GRNI', 'LIABILITY')];
  await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
  await tx.systemAccountMapping.create({ data: { role: 'COGS', accountId: cogs.id } });
  systemAccounts.invalidateCache();
  const warehouseA = await tx.warehouse.create({ data: { code: `SF-A-${t}`, name: `SF A ${t}` } });
  const warehouseB = await tx.warehouse.create({ data: { code: `SF-B-${t}`, name: `SF B ${t}` } });
  const customer = await tx.party.create({ data: { name: `IT-SF Customer ${t}`, partyType: 'Customer', isActive: true } });
  const supplier = await tx.party.create({ data: { name: `IT-SF Supplier ${t}`, partyType: 'Supplier', isActive: true } });
  const item = await tx.inventoryItem.create({
    data: { code: `SF-${t}`, name: `Beras SF ${t}`, unit: 'kg', isActive: true, accountId: inventory.id },
  });
  return {
    year, fyId: fy.id, nextFyId: next?.id ?? null, userId: user.id, warehouseA, warehouseB, customer, supplier,
    accounts: { inventory, cogs, receiptOffset }, item: { id: item.id, name: item.name },
  };
}

/**
 * Goods received through the real STT service (submitGoodsReceiptInTx, value ledger since PR-6.4c1):
 * `qty` at `avg` into the warehouse, an In row with value_delta = round(qty x avg, 2) and the STT
 * journal of the same amount, DR the item's inventory account / CR Hutang Belum Tagih.
 */
export async function receiveStock(
  tx: Tx,
  w: SalesFlowWorld,
  input: { warehouseId: string; qty: Decimal.Value; avg: Decimal.Value; day: string },
): Promise<{ movementId: string; value: Decimal; goodsReceiptId: string }> {
  const stt = await submitGoodsReceiptInTx(tx, {
    date: input.day,
    partyId: w.supplier.id,
    items: [{
      inventoryItemId: w.item.id, warehouseId: input.warehouseId, itemName: w.item.name,
      quantity: Number(input.qty), unit: 'kg', lockedUnitCost: Number(input.avg),
    }],
  }, w.userId);
  const line = await tx.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: stt.id }, include: { stockMovement: true } });
  return { movementId: line.stockMovementId!, value: new Decimal(line.stockMovement!.valueDelta.toString()), goodsReceiptId: stt.id };
}

/** A delivery order of the world's item through the real service, one line per quantity. */
export function deliver(tx: Tx, w: SalesFlowWorld, day: string, lines: { qty: number; warehouseId?: string }[]) {
  return submitDeliveryOrderInTx(tx, {
    date: day,
    partyId: w.customer.id,
    items: lines.map((l) => ({
      inventoryItemId: w.item.id, warehouseId: l.warehouseId ?? w.warehouseA.id, itemName: w.item.name, quantity: l.qty, unit: 'kg',
    })),
  }, w.userId);
}

/** Invoice terms on top of a delivery order: rate (per line with `rates`), PPN/PPh % per line, header potongan and biaya lain. */
export interface InvoiceDeliveryOptions {
  rate: number;
  /** Overrides the billed quantity of every line (an invoice quantity that differs from the note). */
  qty?: number;
  /** Rate per delivery order line, in its order; `rate` for the lines past its end. */
  rates?: number[];
  taxPct?: number;
  pphPct?: number;
  potongan?: number;
  biayaLain?: number;
}

/**
 * An invoice that bills every line of the delivery order through the real service; `qty` overrides
 * the billed quantity of every line, the other options add the line taxes and header adjustments
 * the net return values split (PR-8.R1).
 */
export function invoiceDelivery(
  tx: Tx,
  w: SalesFlowWorld,
  day: string,
  doc: { items: { id: string; quantity: Prisma.Decimal | number }[] },
  opts: InvoiceDeliveryOptions,
) {
  return submitSalesInvoiceInTx(tx, {
    date: day,
    partyId: w.customer.id,
    items: doc.items.map((line, i) => ({
      itemName: w.item.name, itemType: 'product' as const, inventoryItemId: w.item.id, deliveryOrderItemId: line.id,
      quantity: opts.qty ?? Number(line.quantity), unit: 'kg', rate: opts.rates?.[i] ?? opts.rate,
      taxPct: opts.taxPct, pphPct: opts.pphPct,
    })),
    potongan: opts.potongan,
    biayaLain: opts.biayaLain,
  }, w.userId);
}

/** Another item of the world on the same leaf inventory account, for a note of several items. */
export async function addItem(tx: Tx, label: string, inventoryAccountId: string): Promise<{ id: string; name: string }> {
  const t = tag();
  const item = await tx.inventoryItem.create({
    data: { code: `SF-${label}-${t}`, name: `${label} SF ${t}`, unit: 'kg', isActive: true, accountId: inventoryAccountId },
  });
  return { id: item.id, name: item.name };
}

export interface NoteLine {
  /** null: a non-inventory line (a sack, freight) that moves no stock. */
  itemId: string | null;
  name: string;
  qty: number;
  warehouseId?: string;
  unit?: string;
}

/** A delivery order of several lines through the real service; the Customer defaults to the world's. */
export function deliverLines(tx: Tx, w: SalesFlowWorld, day: string, lines: NoteLine[], partyId: string = w.customer.id) {
  return submitDeliveryOrderInTx(tx, {
    date: day,
    partyId,
    items: lines.map((l) => ({
      inventoryItemId: l.itemId, warehouseId: l.itemId ? (l.warehouseId ?? w.warehouseA.id) : null,
      itemName: l.name, quantity: l.qty, unit: l.unit ?? 'kg',
    })),
  }, w.userId);
}

type NoteForBilling = {
  items: { id: string; inventoryItemId: string | null; warehouseId: string | null; itemName: string; quantity: Prisma.Decimal | number; unit: string }[];
};

/** Invoice lines that bill the note line for line at `rate`, the way the invoice form sends them. */
export function billLinesOf(doc: NoteForBilling, rate: number): SubmitSalesInvoiceInput['items'] {
  return doc.items.map((line) => ({
    itemName: line.itemName, itemType: 'product' as const, inventoryItemId: line.inventoryItemId, warehouseId: line.warehouseId,
    deliveryOrderItemId: line.id, quantity: Number(line.quantity), unit: line.unit, rate,
  }));
}

/**
 * A legacy direct-sale invoice (from before sales went through the Surat Jalan): an invoice line of
 * the world's item and an Out movement owned by the invoice ('SalesInvoice', through the value
 * ledger), then the note made afterwards from it by the real `/from-invoice` service, whose line
 * points at that movement. No journal: the tests look at stock and the note. `billedQty`: the
 * invoice line's qty differs from its movement's (a -CORR-QTY revision), so the note line matches
 * no movement and keeps none.
 */
export async function legacyDirectSaleWithNote(
  tx: Tx,
  w: SalesFlowWorld,
  input: { day: string; qty: number; rate: number; warehouseId?: string; billedQty?: number },
): Promise<{ invoiceId: string; deliveryOrderId: string; movementId: string }> {
  const warehouseId = input.warehouseId ?? w.warehouseA.id;
  const date = new Date(input.day);
  const billedQty = input.billedQty ?? input.qty;
  const amount = new Decimal(billedQty).times(input.rate).toNumber();
  const sales = await systemAccounts.getAccount('SALES');
  const invoice = await tx.salesInvoice.create({
    data: {
      invoiceNumber: `SI-LEGACY-${tag()}`, date, partyId: w.customer.id, grandTotal: amount, outstanding: amount,
      status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId, submittedAt: date,
      items: {
        create: [{
          itemName: w.item.name, itemType: 'product', inventoryItemId: w.item.id, warehouseId,
          quantity: billedQty, unit: 'kg', rate: input.rate, amount, accountId: sales.id,
        }],
      },
    },
  });
  const out = await postOutbound(tx, {
    itemId: w.item.id, warehouseId, movementType: 'Out', quantity: input.qty, date, fiscalYearId: w.fyId,
    createdById: w.userId, referenceType: 'SalesInvoice', referenceId: invoice.id, referenceNumber: invoice.invoiceNumber,
    offsetAccountId: w.accounts.cogs.id,
  });
  const note = await createDeliveryOrderFromInvoiceInTx(tx, { invoiceId: invoice.id, date: input.day }, w.userId);
  return { invoiceId: invoice.id, deliveryOrderId: note.id, movementId: out.movement.id };
}

/** Σ debit − credit of the account's live ledger entries (the GL balance of an ASSET or EXPENSE account). */
export async function glBalance(tx: Tx, accountId: string): Promise<Decimal> {
  const sum = await tx.accountingLedgerEntry.aggregate({ where: { accountId, isCancelled: false }, _sum: { debit: true, credit: true } });
  return new Decimal(sum._sum.debit?.toString() ?? 0).minus(sum._sum.credit?.toString() ?? 0);
}

/** The item's stored book: stock, stock_value and average as fixed strings. */
export async function bookOf(tx: Tx, itemId: string) {
  const item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId } });
  return { stock: item.currentStock.toFixed(3), value: item.stockValue.toFixed(2), average: item.averageCost.toFixed(6) };
}
