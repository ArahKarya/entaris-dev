/**
 * The source of a purchase return (E5-R15, plan step 7 §2.8), locked and read for the submit
 * (services/purchaseReturnSubmit.ts): one purchase invoice or one STT, owner decision #18.
 *
 * - Invoice: lock 1a the invoice, then 1b the STT headers of the returned lines. A line can be
 *   returned up to the physical quantity it covers (receipt_qty_covered, the line quantity for an
 *   old invoice without STT) less its active returns, at amount / covered per unit. The goods leave
 *   from the STT line's warehouse and batch, or from the stock-in movement the old invoice wrote.
 * - STT: lock 1b the header, then 1c the returned lines. A line can be returned up to its remainder
 *   not billed yet R (services/purchaseBilling.ts); goods already billed are returned from their
 *   invoice. Customer-owned goods (titipan) and legacy backfill STTs cannot be returned.
 */
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { unbilledRemainder } from './purchaseBilling';
import { matchOwnReceiptMovements } from './purchaseInvoiceRevisionLines';
import { returnAccrualValue, returnPayableValue, returnableQty } from './purchaseReturnLines';
import { assertNoUpgradeHold, assertNoUpgradeHoldOnReceiptLines } from './purchaseUpgradeHold';

type Tx = Prisma.TransactionClient;

/** Error code (400): the invoice or STT is not in a state that can be returned (Draft, Cancelled). */
export const PURCHASE_RETURN_SOURCE_STATUS = 'PURCHASE_RETURN_SOURCE_STATUS';
/** Error code (400): a return line is not a line of the source. */
export const PURCHASE_RETURN_LINE_NOT_FOUND = 'PURCHASE_RETURN_LINE_NOT_FOUND';
/** Error code (400): an invoice line without an inventory item (a service or cost line). */
export const PURCHASE_RETURN_SERVICE_LINE = 'PURCHASE_RETURN_SERVICE_LINE';
/** Error code (400): customer-owned goods (titipan) are not a purchase. */
export const PURCHASE_RETURN_CUSTOMER_OWNED = 'PURCHASE_RETURN_CUSTOMER_OWNED';
/** Error code (400): a legacy backfill STT; its goods are returned from the old invoice. */
export const PURCHASE_RETURN_LEGACY_RECEIPT = 'PURCHASE_RETURN_LEGACY_RECEIPT';
/** Error code (400): more than an invoice line has left to return. */
export const PURCHASE_RETURN_OVER_INVOICE = 'PURCHASE_RETURN_OVER_INVOICE';
/** Error code (400): more than an STT line has left that is not billed. */
export const PURCHASE_RETURN_OVER_UNBILLED = 'PURCHASE_RETURN_OVER_UNBILLED';
/** Error code (400): a line has no warehouse to take the goods from. */
export const PURCHASE_RETURN_NO_WAREHOUSE = 'PURCHASE_RETURN_NO_WAREHOUSE';

const ACTIVE_RETURN = { purchaseReturn: { status: { not: 'Cancelled' as const } } };
const ACTIVE_INVOICE = { purchaseInvoice: { status: { not: 'Cancelled' as const } } };

export interface ReturnLine {
  purchaseInvoiceItemId: string | null;
  /** The STT line whose batch the goods leave (always set for an STT source). */
  goodsReceiptItemId: string | null;
  itemId: string;
  warehouseId: string;
  itemName: string;
  unit: string;
  quantity: Decimal;
  apUnitValue: Decimal;
  /** Payable value given back: Hutang Usaha / credit for an invoice, Hutang Belum Ditagih for an STT. */
  apAmount: Decimal;
  /** The part of apAmount that is VAT credited on the invoice; 0 for an STT. */
  vatCredited: Decimal;
  sourceMovementId: string | null;
}

export interface ReturnSource {
  kind: 'invoice' | 'receipt';
  id: string;
  number: string;
  partyId: string;
  supplierName: string;
  /** The invoice outstanding under its lock (0 for an STT). */
  outstanding: Decimal;
  /** The STT and invoice documents the return may not be dated before. */
  sourceDates: Array<{ number: string; date: Date }>;
  lines: ReturnLine[];
}

export interface ReturnItemInput {
  purchaseInvoiceItemId?: string | null;
  goodsReceiptItemId?: string | null;
}

const qtyText = (d: Decimal) => d.toDecimalPlaces(3).toString();

function lineNotFound(sourceNumber: string): BusinessError {
  return new BusinessError(`Baris retur tidak ada di ${sourceNumber}.`, PURCHASE_RETURN_LINE_NOT_FOUND);
}

function sourceStatus(label: string, number: string, status: string): BusinessError {
  return new BusinessError(`${label} ${number} berstatus ${status}, tidak bisa diretur.`, PURCHASE_RETURN_SOURCE_STATUS);
}

async function lockRows(tx: Tx, table: 'goods_receipts' | 'goods_receipt_items', ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM ${Prisma.raw(table)} WHERE id IN (${Prisma.join([...ids])}) ORDER BY id FOR UPDATE`;
}

/** Locks (1a, 1b) and reads the invoice with the lines being returned. */
async function lockInvoice(tx: Tx, invoiceId: string, items: readonly ReturnItemInput[]) {
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const lineIds = items.flatMap((i) => (i.purchaseInvoiceItemId ? [i.purchaseInvoiceItemId] : []));
  const links = await tx.purchaseInvoiceItem.findMany({
    where: { id: { in: lineIds }, purchaseInvoiceId: invoiceId },
    select: { goodsReceiptItem: { select: { goodsReceiptId: true } } },
  });
  await lockRows(tx, 'goods_receipts', [...new Set(links.flatMap((l) => (l.goodsReceiptItem ? [l.goodsReceiptItem.goodsReceiptId] : [])))].sort());
  return tx.purchaseInvoice.findUnique({
    where: { id: invoiceId },
    include: {
      supplier: { select: { name: true } },
      // Every line: an old invoice's own stock-in movements are paired with all its goods lines.
      items: {
        include: {
          goodsReceiptItem: {
            select: {
              id: true, warehouseId: true, inventoryItemId: true, quantity: true, unit: true, stockMovementId: true,
              goodsReceipt: { select: { sttNumber: true, date: true } },
            },
          },
        },
      },
    },
  });
}

type LockedInvoice = NonNullable<Awaited<ReturnType<typeof lockInvoice>>>;

/** The stock-in movement each goods line of an old invoice without STT wrote (the batch it returns from). */
async function ownMovements(tx: Tx, invoice: LockedInvoice): Promise<Map<string, string>> {
  const own = invoice.items.filter((it) => !it.goodsReceiptItem && it.inventoryItemId);
  if (own.length === 0) return new Map();
  const movements = await tx.stockMovement.findMany({
    where: { referenceType: 'PurchaseInvoice', referenceId: invoice.id, movementType: 'In', isCancelled: false },
    select: { id: true, itemId: true, warehouseId: true, quantity: true },
    orderBy: { movementNumber: 'asc' },
  });
  return matchOwnReceiptMovements(own, movements);
}

async function priorInvoiceReturns(tx: Tx, lineIds: readonly string[]) {
  const rows = await tx.purchaseReturnItem.groupBy({
    by: ['purchaseInvoiceItemId'],
    where: { purchaseInvoiceItemId: { in: [...lineIds] }, ...ACTIVE_RETURN },
    _sum: { quantity: true, apAmount: true, vatCredited: true },
  });
  return new Map(rows.map((r) => [r.purchaseInvoiceItemId!, {
    qty: new Decimal(r._sum.quantity?.toString() ?? 0), amount: new Decimal(r._sum.apAmount?.toString() ?? 0),
    vat: new Decimal(r._sum.vatCredited?.toString() ?? 0),
  }]));
}

export async function loadInvoiceSource(
  tx: Tx, invoiceId: string, items: readonly ReturnItemInput[], quantities: readonly Decimal[],
): Promise<ReturnSource> {
  const invoice = await lockInvoice(tx, invoiceId, items);
  if (!invoice) throw new BusinessError('Invoice pembelian tidak ditemukan.');
  if (invoice.status === 'Draft' || invoice.status === 'Cancelled') throw sourceStatus('Invoice', invoice.invoiceNumber, invoice.status);
  await assertNoUpgradeHold(tx, invoice.id, 'return');
  const [own, prior] = await Promise.all([ownMovements(tx, invoice), priorInvoiceReturns(tx, invoice.items.map((it) => it.id))]);
  const lines = items.map((input, n) => {
    const it = invoice.items.find((l) => l.id === input.purchaseInvoiceItemId);
    if (!it) throw lineNotFound(invoice.invoiceNumber);
    return invoiceReturnLine(it, quantities[n], { own: own.get(it.id) ?? null, prior: prior.get(it.id) });
  });
  const returned = new Set(lines.map((l) => l.purchaseInvoiceItemId));
  const receipts = invoice.items.flatMap((it) => (it.goodsReceiptItem && returned.has(it.id) ? [it.goodsReceiptItem.goodsReceipt] : []));
  return {
    kind: 'invoice', id: invoice.id, number: invoice.invoiceNumber, partyId: invoice.partyId, supplierName: invoice.supplier.name,
    outstanding: new Decimal(invoice.outstanding.toString()),
    sourceDates: [{ number: invoice.invoiceNumber, date: invoice.date }, ...receipts.map((r) => ({ number: r.sttNumber, date: r.date }))],
    lines,
  };
}

function invoiceReturnLine(
  it: LockedInvoice['items'][number],
  quantity: Decimal,
  ctx: { own: string | null; prior?: { qty: Decimal; amount: Decimal; vat: Decimal } },
): ReturnLine {
  const gr = it.goodsReceiptItem;
  const itemId = gr?.inventoryItemId ?? it.inventoryItemId;
  if (!itemId) {
    throw new BusinessError(`Baris "${it.itemName}" bukan barang persediaan (jasa atau biaya), jadi tidak bisa diretur.`, PURCHASE_RETURN_SERVICE_LINE);
  }
  const warehouseId = gr?.warehouseId ?? it.warehouseId;
  if (!warehouseId) {
    throw new BusinessError(`Baris "${it.itemName}" tidak punya gudang, jadi barangnya tidak bisa dikeluarkan.`, PURCHASE_RETURN_NO_WAREHOUSE);
  }
  const covered = new Decimal((gr ? it.receiptQtyCovered ?? gr.quantity : it.quantity).toString());
  const returned = ctx.prior ?? { qty: new Decimal(0), amount: new Decimal(0), vat: new Decimal(0) };
  const left = returnableQty(covered, returned.qty);
  if (quantity.gt(left)) {
    throw new BusinessError(
      `Qty retur "${it.itemName}" (${qtyText(quantity)}) melebihi sisa yang bisa diretur dari Invoice ini (${qtyText(left)}).`,
      PURCHASE_RETURN_OVER_INVOICE,
    );
  }
  const share = { covered, returnedQty: returned.qty, quantity };
  const value = returnPayableValue({ ...share, amount: new Decimal(it.amount.toString()), returnedAmount: returned.amount });
  const vat = returnPayableValue({ ...share, amount: new Decimal(it.vatCredited.toString()), returnedAmount: returned.vat });
  return {
    purchaseInvoiceItemId: it.id, goodsReceiptItemId: gr?.id ?? null, itemId, warehouseId, itemName: it.itemName,
    unit: gr?.unit ?? it.unit, quantity, apUnitValue: value.unitValue, apAmount: value.amount, vatCredited: vat.amount,
    sourceMovementId: gr ? gr.stockMovementId : ctx.own,
  };
}

/** Locks (1b, 1c) and reads the STT with the lines being returned. */
async function lockReceipt(tx: Tx, goodsReceiptId: string, items: readonly ReturnItemInput[]) {
  await lockRows(tx, 'goods_receipts', [goodsReceiptId]);
  const lineIds = items.flatMap((i) => (i.goodsReceiptItemId ? [i.goodsReceiptItemId] : []));
  const own = await tx.goodsReceiptItem.findMany({ where: { id: { in: lineIds }, goodsReceiptId }, select: { id: true } });
  await lockRows(tx, 'goods_receipt_items', own.map((l) => l.id).sort());
  return tx.goodsReceipt.findUnique({
    where: { id: goodsReceiptId },
    include: { supplier: { select: { name: true } }, items: { where: { id: { in: lineIds } } } },
  });
}

async function accrualReversedOf(tx: Tx, lineIds: readonly string[]): Promise<Map<string, Decimal>> {
  const rows = await tx.purchaseInvoiceItem.groupBy({
    by: ['goodsReceiptItemId'],
    where: { goodsReceiptItemId: { in: [...lineIds] }, ...ACTIVE_INVOICE },
    _sum: { accrualReversed: true },
  });
  return new Map(rows.map((r) => [r.goodsReceiptItemId!, new Decimal(r._sum.accrualReversed?.toString() ?? 0)]));
}

export async function loadReceiptSource(
  tx: Tx, goodsReceiptId: string, items: readonly ReturnItemInput[], quantities: readonly Decimal[],
): Promise<ReturnSource> {
  const stt = await lockReceipt(tx, goodsReceiptId, items);
  if (!stt) throw new BusinessError('STT tidak ditemukan.');
  if (stt.status !== 'Submitted') throw sourceStatus('STT', stt.sttNumber, stt.status);
  if (stt.isCustomerOwned) {
    throw new BusinessError(`STT ${stt.sttNumber} berisi barang titipan Customer, bukan pembelian, jadi tidak bisa diretur ke Supplier.`, PURCHASE_RETURN_CUSTOMER_OWNED);
  }
  if (stt.isLegacyBackfill) {
    throw new BusinessError(`STT ${stt.sttNumber} dibuat otomatis dari Invoice lama. Buat returnya dari Invoice tersebut.`, PURCHASE_RETURN_LEGACY_RECEIPT);
  }
  await assertNoUpgradeHoldOnReceiptLines(tx, stt.items.map((l) => l.id));
  const reversed = await accrualReversedOf(tx, stt.items.map((l) => l.id));
  const lines = items.map((input, n) => {
    const gr = stt.items.find((l) => l.id === input.goodsReceiptItemId);
    if (!gr) throw lineNotFound(stt.sttNumber);
    return receiptReturnLine(gr, quantities[n], reversed.get(gr.id) ?? new Decimal(0));
  });
  return {
    kind: 'receipt', id: stt.id, number: stt.sttNumber, partyId: stt.partyId, supplierName: stt.supplier.name,
    outstanding: new Decimal(0), sourceDates: [{ number: stt.sttNumber, date: stt.date }], lines,
  };
}

type LockedReceiptLine = NonNullable<Awaited<ReturnType<typeof lockReceipt>>>['items'][number];

function receiptReturnLine(gr: LockedReceiptLine, quantity: Decimal, accrualReversed: Decimal): ReturnLine {
  const remainder = unbilledRemainder({
    quantity: new Decimal(gr.quantity.toString()),
    qtyInvoiced: new Decimal(gr.qtyInvoiced.toString()),
    qtyReturnedUnbilled: new Decimal(gr.qtyReturnedUnbilled.toString()),
  });
  if (quantity.gt(remainder)) {
    throw new BusinessError(
      `Qty retur "${gr.itemName}" (${qtyText(quantity)}) melebihi sisa STT yang belum ditagih (${qtyText(Decimal.max(remainder, 0))}). Barang yang sudah ditagih diretur dari Invoice-nya.`,
      PURCHASE_RETURN_OVER_UNBILLED,
    );
  }
  const value = returnAccrualValue({
    receiptQty: new Decimal(gr.quantity.toString()), lockedUnitCost: new Decimal(gr.lockedUnitCost.toString()), remainder,
    accrualReversed, accrualReturned: new Decimal(gr.accrualReturned.toString()), quantity,
  });
  return {
    purchaseInvoiceItemId: null, goodsReceiptItemId: gr.id, itemId: gr.inventoryItemId, warehouseId: gr.warehouseId,
    itemName: gr.itemName, unit: gr.unit, quantity, apUnitValue: value.unitValue, apAmount: value.amount, vatCredited: new Decimal(0),
    sourceMovementId: gr.stockMovementId,
  };
}
