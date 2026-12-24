import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { roundingSlack } from '../goodsReceiptEstimate';
import { outboundValue } from './inventoryValueMath';

export interface EstimatedStockValue {
  value: Decimal;
  /** How far cents rounded off in the stock value may move this value while no price changes. */
  slack: Decimal;
}

const dec = (v: { toString(): string }) => new Decimal(v.toString());

/**
 * What postOutbound would take out of the stock value now for each line, without posting or locking
 * anything. Like there, a line that repeats an item sees what the earlier line left.
 */
export async function estimateStockOut(db: Pick<Prisma.TransactionClient, 'inventoryItem'>, lines: readonly { itemId: string; quantity: Decimal.Value }[]): Promise<EstimatedStockValue[]> {
  const rows = await db.inventoryItem.findMany({
    where: { id: { in: [...new Set(lines.map((l) => l.itemId))] } }, select: { id: true, currentStock: true, stockValue: true, averageCost: true },
  });
  const books = new Map(rows.map((i) => [i.id, { stock: dec(i.currentStock), value: dec(i.stockValue), average: dec(i.averageCost) }]));
  return lines.map(({ itemId, quantity }) => {
    const book = books.get(itemId);
    if (!book) throw new BusinessError('Item stok tidak ditemukan.');
    const value = outboundValue(book.stock, book.value, book.average, quantity);
    books.set(itemId, { ...book, stock: book.stock.minus(quantity), value: book.value.minus(value) });
    return { value, slack: roundingSlack(quantity, book.stock, value) };
  });
}
