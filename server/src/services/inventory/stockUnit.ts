/**
 * A stock item is written in its stock unit in every document (UI audit finding 4). Quantities move
 * stock as they are, without conversion, so "1 Ton" of an item kept in kg would move 1 kg.
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { sameUnit } from '../purchasing/poPricing';

type Tx = Prisma.TransactionClient;

/** Error code: a line of a stock item is in another unit than the item's stock unit. */
export const STOCK_UNIT_MISMATCH = 'STOCK_UNIT_MISMATCH';

interface UnitLine {
  inventoryItemId?: string | null;
  unit?: string | null;
}

interface StockItem {
  name: string;
  unit: string;
}

/** Name and stock unit of the lines' items, by item id. */
export async function stockItems(tx: Tx, lines: readonly UnitLine[]): Promise<Map<string, StockItem>> {
  const ids = [...new Set(lines.flatMap((l) => (l.inventoryItemId ? [l.inventoryItemId] : [])))];
  if (ids.length === 0) return new Map();
  const items = await tx.inventoryItem.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, unit: true } });
  return new Map(items.map((i) => [i.id, i]));
}

/** The Sales Order whose lines are checked; `noteExists`: for a delivery note already made from it. */
interface SourceOrder {
  soNumber: string;
  noteExists?: boolean;
}

function mismatch(unit: string, item: StockItem, order?: SourceOrder): BusinessError {
  if (order?.noteExists) {
    return new BusinessError(
      `Sales Order ${order.soNumber} memakai satuan ${unit} untuk '${item.name}', padahal stoknya dalam ${item.unit}. ` +
        'Stok tidak dikonversi otomatis. Batalkan surat jalan ini, buat Sales Order baru dengan satuan stok, lalu kirim dari sana.',
      STOCK_UNIT_MISMATCH,
    );
  }
  if (order) {
    return new BusinessError(
      `Sales Order ${order.soNumber} memakai satuan ${unit} untuk '${item.name}', padahal stoknya dalam ${item.unit}. ` +
        'Stok tidak dikonversi otomatis. Buat Sales Order baru dengan satuan stok, lalu kirim dari sana.',
      STOCK_UNIT_MISMATCH,
    );
  }
  return new BusinessError(
    `Satuan '${item.name}' harus ${item.unit} (satuan stok), bukan ${unit}. ` +
      'Stok tidak dikonversi otomatis, jadi sesuaikan juga jumlah dan harganya.',
    STOCK_UNIT_MISMATCH,
  );
}

/**
 * Refuses a stock line in another unit than the item's (case and outer spaces ignored). Lines without
 * a stock item keep their free unit. `order`: the lines are the ones of this Sales Order.
 */
export async function assertStockUnits(tx: Tx, lines: readonly UnitLine[], order?: SourceOrder): Promise<void> {
  const items = await stockItems(tx, lines);
  for (const line of lines) {
    const item = line.inventoryItemId ? items.get(line.inventoryItemId) : undefined;
    if (item && line.unit && !sameUnit(line.unit, item.unit)) throw mismatch(line.unit, item, order);
  }
}

/** The lines checked by assertStockUnits, a stock line without a unit getting the item's. */
export async function withStockUnits<T extends UnitLine>(tx: Tx, lines: readonly T[]): Promise<T[]> {
  await assertStockUnits(tx, lines);
  const items = await stockItems(tx, lines);
  return lines.map((l) => (l.unit || !l.inventoryItemId ? l : { ...l, unit: items.get(l.inventoryItemId)?.unit ?? l.unit }));
}
