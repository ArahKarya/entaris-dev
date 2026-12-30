import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { linkedToPoLines, provisionalCost, type SubmitGoodsReceiptInput } from './goodsReceiptSubmit';
import { averageAfter, negativeSettlement } from './inventory/inventoryValueMath';
import { hasOpenLegacyCogsQueue } from './inventory/negativeStockSettle';
import { loadPurchaseVatContext } from './purchasing/purchaseLineVat';

export interface EstimatedReceiptLine {
  line: SubmitGoodsReceiptInput['items'][number];
  unitCost: Decimal;
  value: Decimal;
  /** How far cents rounded off in the stock value may move this value while no price changes. */
  slack: Decimal;
}

const NO_STOCK = { stock: new Decimal(0), value: new Decimal(0), average: new Decimal(0) };
/** Every posting of an item rounds its stock value by up to half a cent; this allows for ten of them. */
const ROUNDED_OFF = 0.05;
const MIN_SLACK = 1;
/** No more than this part of the value, however little stock is left. */
const MAX_SLACK_PART = 0.00001;
const dec = (v: { toString(): string }) => new Decimal(v.toString());

/** How far cents rounded off in the stock value may move `value` of `quantity` at the average of `held`. */
export function roundingSlack(quantity: Decimal.Value, held: Decimal, value: Decimal): Decimal {
  const shift = held.gt(0) ? new Decimal(quantity).times(ROUNDED_OFF).div(held) : 0;
  return Decimal.max(MIN_SLACK, Decimal.min(shift, value.times(MAX_SLACK_PART)));
}

/**
 * What submitGoodsReceiptInTx would post now for these lines of the company's own goods, without posting
 * or locking anything. Like there, a line that repeats an item sees the average after the earlier line.
 * Throws the same BusinessError when a line fits more than one PO line.
 */
export async function estimateGoodsReceipt(db: Prisma.TransactionClient, body: Pick<SubmitGoodsReceiptInput, 'date' | 'purchaseOrderId' | 'items'>): Promise<EstimatedReceiptLine[]> {
  const lines = body.purchaseOrderId ? await linkedToPoLines(db, body.purchaseOrderId, body.items) : body.items;
  const itemIds = [...new Set(lines.map((l) => l.inventoryItemId))];
  const [items, poRows, { regime }] = await Promise.all([
    db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, currentStock: true, stockValue: true, averageCost: true } }),
    db.purchaseOrderItem.findMany({
      where: { id: { in: lines.flatMap((l) => l.purchaseOrderItemId ?? []) }, purchaseOrderId: body.purchaseOrderId ?? '' },
      select: { id: true, estimatedRate: true, discount: true, unit: true, inventoryItemId: true, taxPct: true, vatTreatment: true, vatSharePct: true },
    }),
    loadPurchaseVatContext(db, body.date),
  ]);
  const poLines = new Map(poRows.map((p) => [p.id, p]));
  const books = new Map(items.map((i) => [i.id, { stock: dec(i.currentStock), value: dec(i.stockValue), average: dec(i.averageCost) }]));
  const estimated: EstimatedReceiptLine[] = [];
  for (const line of lines) {
    const id = line.inventoryItemId;
    const book = books.get(id) ?? NO_STOCK;
    const cost = provisionalCost(line, { id, averageCost: book.average }, regime, poLines.get(line.purchaseOrderItemId ?? ''));
    const held = dec(items.find((i) => i.id === id)?.currentStock ?? 0);
    estimated.push({ line, ...cost, slack: roundingSlack(line.quantity, held, cost.value) });
    const settled = book.stock.lt(0) && !(await hasOpenLegacyCogsQueue(db, id)) ? negativeSettlement(book.stock, book.value, line.quantity, cost.value) : 0;
    const [stock, value] = [book.stock.plus(line.quantity), book.value.plus(cost.value).plus(settled)];
    books.set(id, { stock, value, average: averageAfter(stock, value, book.average) });
  }
  return estimated;
}
