import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';

/** Error code (400): the document would sell, buy or use goods that belong to a Customer. */
export const ITEM_CONSIGNED = 'ITEM_CONSIGNED';

/**
 * Refuses items that are a Customer's goods kept in our warehouse (rule 21). They come in through a
 * receipt of consigned goods, are processed in a run for their owner and leave on a consignment return
 * note only. `label` names the document, e.g. "Surat Jalan penjualan".
 */
export async function assertNotConsigned(
  tx: Pick<Prisma.TransactionClient, 'inventoryItem'>,
  itemIds: Iterable<string | null | undefined>,
  label: string,
): Promise<void> {
  const ids = [...new Set([...itemIds].filter((id): id is string => !!id))];
  if (ids.length === 0) return;
  const consigned = await tx.inventoryItem.findMany({
    where: { id: { in: ids }, consignmentOwnerId: { not: null } },
    select: { name: true },
    orderBy: { name: 'asc' },
  });
  if (consigned.length === 0) return;
  throw new BusinessError(
    `${label} tidak boleh memakai barang titipan Customer: ${consigned.map((i) => i.name).join(', ')}. Pilih barang milik sendiri.`,
    ITEM_CONSIGNED,
  );
}

/** Refuses stock of a Customer entered by hand: it would get a value of ours, or leave without its reason. */
export async function assertNoConsignedStockEntry(tx: Pick<Prisma.TransactionClient, 'inventoryItem'>, itemId: string, label: string): Promise<void> {
  const item = await tx.inventoryItem.findFirst({ where: { id: itemId, consignmentOwnerId: { not: null } }, select: { name: true } });
  if (!item) return;
  throw new BusinessError(
    `${label} tidak dapat dicatat untuk barang titipan Customer '${item.name}'. Gunakan STT Titipan, Surat Jalan Pengembalian Titipan, atau stok opname Customer itu.`,
    ITEM_CONSIGNED,
  );
}
