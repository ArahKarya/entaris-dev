// Sets the VAT status of several stock items at once: the way to answer it for the items of an upgraded book.
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { BusinessError } from '../../utils/errors';
import { lockInventoryRows } from './stockLocks';

/** Error code (404): one of the items does not exist (any more). */
export const ITEM_VAT_STATUS_ITEM_MISSING = 'ITEM_VAT_STATUS_ITEM_MISSING';

export const ITEM_VAT_STATUS_MAX = 200;

export const SetItemVatStatusSchema = z.object({
  ids: z.array(z.string().uuid('Item stok tidak valid.')).min(1, 'Pilih minimal satu item stok.').max(ITEM_VAT_STATUS_MAX, `Paling banyak ${ITEM_VAT_STATUS_MAX} item sekali ubah.`),
  vatStatus: z.enum(['TAXABLE', 'EXEMPT', 'NOT_TAXABLE'], { message: 'Status PPN harus TAXABLE, EXEMPT, atau NOT_TAXABLE.' }).nullable(),
});

export type SetItemVatStatusInput = z.infer<typeof SetItemVatStatusSchema>;

/** All or none. Documents made before keep the status and rate stored on their lines. */
export async function setItemVatStatus(tx: Prisma.TransactionClient, { ids, vatStatus }: SetItemVatStatusInput): Promise<{ updated: number }> {
  const unique = [...new Set(ids)];
  await lockInventoryRows(tx, { itemIds: unique }); // in id order, as every stock posting takes them
  const { count } = await tx.inventoryItem.updateMany({ where: { id: { in: unique } }, data: { vatStatus } });
  if (count !== unique.length) throw new BusinessError('Ada item stok yang sudah tidak ada. Muat ulang daftar lalu coba lagi.', ITEM_VAT_STATUS_ITEM_MISSING, 404);
  return { updated: count };
}
