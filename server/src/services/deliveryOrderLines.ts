// Writes the lines of an edited delivery note in place, so a line keeps its id, and with it its price and
// accrual history (plan section 1.2 rule 6).
import type { DeliveryOrderItem, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code (400): the edit removes a line that a cancelled return or a reopened closing still names. */
export const DO_LINE_HAS_HISTORY = 'DO_LINE_HAS_HISTORY';

export interface NoteLineData {
  inventoryItemId: string | null;
  warehouseId: string | null;
  itemName: string;
  quantity: number;
  unit: string;
  description: string | null;
  stockMovementId: string | null;
  salesOrderItemId: string | null;
}

/** What makes a line without a kept movement the same line: its item, else its name and unit. */
const keyOf = (l: { inventoryItemId: string | null; itemName: string; unit: string }): string =>
  l.inventoryItemId ?? `${l.itemName.trim().toLowerCase()}|${l.unit.trim().toLowerCase()}`;

type OldLine = Pick<DeliveryOrderItem, 'id' | 'inventoryItemId' | 'itemName' | 'unit' | 'stockMovementId' | 'quantity'>;

const sameQuantity = (old: Pick<OldLine, 'quantity'>, line: Pick<NoteLineData, 'quantity'>): boolean =>
  new Decimal(old.quantity.toString()).eq(new Decimal(line.quantity).toDecimalPlaces(3));

/** The old line each new line continues, by new line index: first by kept movement, then by what it holds, an equal quantity first. */
export function pairNoteLines(
  olds: readonly OldLine[],
  news: readonly NoteLineData[],
  keptMovements: ReadonlyMap<number, string>,
): Map<number, string> {
  const byMovement = new Map(olds.flatMap((o) => (o.stockMovementId ? [[o.stockMovementId, o.id] as const] : [])));
  const pairs = new Map([...keptMovements].flatMap(([index, movementId]) => {
    const id = byMovement.get(movementId);
    return id ? [[index, id] as const] : [];
  }));
  const free = olds.filter((o) => ![...pairs.values()].includes(o.id));
  for (const equalOnly of [true, false]) {
    for (const [index, line] of news.entries()) {
      if (pairs.has(index)) continue;
      const at = free.findIndex((o) => keyOf(o) === keyOf(line) && (!equalOnly || sameQuantity(o, line)));
      if (at >= 0) pairs.set(index, free.splice(at, 1)[0].id);
    }
  }
  return pairs;
}

type PricedOldLine = OldLine & Pick<DeliveryOrderItem, 'warehouseId' | 'price' | 'priceDiscount' | 'priceTaxPct'>;

const priceKey = (o: PricedOldLine): string => [o.price, o.priceDiscount, o.priceTaxPct].map((v) => v?.toFixed(2) ?? '').join('|');

/**
 * New lines whose old line is a guess between lines of the same goods at different prices. The request names
 * no line, so with two lines of rice at Rp1.000 and Rp2.000, one removed and the other changed, nothing tells
 * which one stayed. Its price is then cleared, to be typed again, never taken from the wrong line. An
 * unchanged quantity, or the only line left, does tell.
 */
export function linesWithUnsurePrice(olds: readonly PricedOldLine[], news: readonly NoteLineData[], pairs: ReadonlyMap<number, string>): Set<number> {
  const byId = new Map(olds.map((o) => [o.id, o]));
  const matched = [...pairs].map(([index, id]) => ({ index, line: news[index], old: byId.get(id)! }));
  const pricesDiffer = (lines: readonly PricedOldLine[]): boolean => new Set(lines.map(priceKey)).size > 1;
  return new Set(matched.filter(({ line, old }) => {
    const moved = line.warehouseId !== old.warehouseId;
    const sameGoods = olds.filter((o) => keyOf(o) === keyOf(old) && (moved || o.warehouseId === old.warehouseId));
    if (sameQuantity(old, line)) {
      const twins = sameGoods.filter((o) => sameQuantity(o, line));
      const kept = matched.filter((m) => twins.includes(m.old) && sameQuantity(m.old, m.line));
      return kept.length < twins.length && pricesDiffer(twins);
    }
    const unchanged = new Set(matched.filter((m) => sameQuantity(m.old, m.line)).map((m) => m.old.id));
    return pricesDiffer(sameGoods.filter((o) => !unchanged.has(o.id)));
  }).map((m) => m.index));
}

const NO_PRICE = { price: null, priceDiscount: null, priceTaxPct: null, priceSetBy: null, priceSetAt: null };

async function removeLines(tx: Tx, lines: readonly DeliveryOrderItem[]): Promise<void> {
  if (lines.length === 0) return;
  const ids = lines.map((l) => l.id);
  const kept = await tx.deliveryOrderItem.findFirst({
    where: { id: { in: ids }, OR: [{ returnItems: { some: {} } }, { closureLines: { some: {} } }] }, select: { itemName: true },
  });
  if (kept) {
    throw new BusinessError(
      `Baris '${kept.itemName}' pernah diretur atau ditutup sisanya, jadi tidak bisa dihapus. Batalkan Surat Jalan ini lalu buat yang baru.`,
      DO_LINE_HAS_HISTORY,
    );
  }
  await tx.deliveryOrderItem.deleteMany({ where: { id: { in: ids } } });
}

/** Returns the line ids in the order of `news`. A price stays with its line unless linesWithUnsurePrice. */
export async function replaceNoteLinesInTx(
  tx: Tx, note: { id: string; items: readonly DeliveryOrderItem[] }, news: readonly NoteLineData[], keptMovements: ReadonlyMap<number, string>,
): Promise<string[]> {
  const pairs = pairNoteLines(note.items, news, keptMovements);
  const unsure = linesWithUnsurePrice(note.items, news, pairs);
  const staying = new Set(pairs.values());
  await removeLines(tx, note.items.filter((l) => !staying.has(l.id)));
  // stock_movement_id is unique: released first, so two lines may swap.
  await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: note.id }, data: { stockMovementId: null } });
  const ids: string[] = [];
  for (const [index, line] of news.entries()) {
    const id = pairs.get(index);
    const row = id
      ? await tx.deliveryOrderItem.update({ where: { id }, data: unsure.has(index) ? { ...line, ...NO_PRICE } : line, select: { id: true } })
      : await tx.deliveryOrderItem.create({ data: { ...line, deliveryOrderId: note.id }, select: { id: true } });
    ids.push(row.id);
  }
  return ids;
}
