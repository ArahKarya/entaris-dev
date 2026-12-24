import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { linkedToPoLines, provisionalCost, type SubmitGoodsReceiptInput } from './goodsReceiptSubmit';
import { averageAfter, negativeSettlement } from './inventory/inventoryValueMath';
import { hasOpenLegacyCogsQueue } from './inventory/negativeStockSettle';

export interface EstimatedReceiptLine {
  line: SubmitGoodsReceiptInput['items'][number];
  unitCost: Decimal;
  value: Decimal;
}

const NO_STOCK = { stock: new Decimal(0), value: new Decimal(0), average: new Decimal(0) };
const dec = (v: { toString(): string }) => new Decimal(v.toString());

/**
 * What submitGoodsReceiptInTx would post now for these lines of the company's own goods, without posting
 * or locking anything. Like there, a line that repeats an item sees the average after the earlier line.
 * Throws the same BusinessError when a line fits more than one PO line.
 */
export async function estimateGoodsReceipt(db: Prisma.TransactionClient, body: Pick<SubmitGoodsReceiptInput, 'purchaseOrderId' | 'items'>): Promise<EstimatedReceiptLine[]> {
  const lines = body.purchaseOrderId ? await linkedToPoLines(db, body.purchaseOrderId, body.items) : body.items;
  const itemIds = [...new Set(lines.map((l) => l.inventoryItemId))];
  const [items, poRows] = await Promise.all([
    db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, currentStock: true, stockValue: true, averageCost: true } }),
    db.purchaseOrderItem.findMany({
      where: { id: { in: lines.flatMap((l) => l.purchaseOrderItemId ?? []) }, purchaseOrderId: body.purchaseOrderId ?? '' },
      select: { id: true, estimatedRate: true, discount: true, unit: true, inventoryItemId: true },
    }),
  ]);
  const poLines = new Map(poRows.map((p) => [p.id, p]));
  const books = new Map(items.map((i) => [i.id, { stock: dec(i.currentStock), value: dec(i.stockValue), average: dec(i.averageCost) }]));
  const estimated: EstimatedReceiptLine[] = [];
  for (const line of lines) {
    const id = line.inventoryItemId;
    const book = books.get(id) ?? NO_STOCK;
    const cost = provisionalCost(line, { id, averageCost: book.average }, poLines.get(line.purchaseOrderItemId ?? ''));
    estimated.push({ line, ...cost });
    const settled = book.stock.lt(0) && !(await hasOpenLegacyCogsQueue(db, id)) ? negativeSettlement(book.stock, book.value, line.quantity, cost.value) : 0;
    const [stock, value] = [book.stock.plus(line.quantity), book.value.plus(cost.value).plus(settled)];
    books.set(id, { stock, value, average: averageAfter(stock, value, book.average) });
  }
  return estimated;
}
