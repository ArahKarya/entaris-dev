/** Whose goods a stock count is about (rule 22): one Customer's consigned goods, or our own. Never both. */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { consignmentOwner, consignedToOther } from '../consignmentVariant';
import { ITEM_CONSIGNED } from './consignmentGuard';

/** The items a count of this owner may hold; without an owner, our own. */
export const itemsOfOwner = (ownerPartyId: string | null | undefined): Prisma.InventoryItemWhereInput => ({ consignmentOwnerId: ownerPartyId ?? null });

/** Owner of a count, as its answers name it. */
export const OWNER_PARTY = { select: { id: true, name: true } } as const;

/** Every item exists and is of the owner of the count. */
export async function assertCountedItems(db: Prisma.TransactionClient, itemIds: readonly string[], ownerPartyId: string | null | undefined): Promise<void> {
  const owner = ownerPartyId ? await consignmentOwner(db, ownerPartyId) : null;
  const items = await db.inventoryItem.findMany({ where: { id: { in: [...itemIds] } }, select: { id: true, name: true, consignmentOwnerId: true } });
  const known = new Set(items.map((i) => i.id));
  const missing = itemIds.find((id) => !known.has(id));
  if (missing) throw new BusinessError(`Item dengan ID ${missing} tidak ditemukan.`);
  const others = items.filter((i) => (i.consignmentOwnerId ?? null) !== (owner?.id ?? null));
  if (others.length === 0) return;
  if (!owner) {
    throw new BusinessError(
      `Barang titipan Customer dihitung di stok opname tersendiri: ${others.map((i) => i.name).join(', ')}. Pilih Customer pemiliknya di stok opname itu.`, ITEM_CONSIGNED,
    );
  }
  const own = others.find((i) => !i.consignmentOwnerId);
  if (own) throw new BusinessError(`'${own.name}' barang milik sendiri. Stok opname titipan ${owner.name} hanya berisi barang titipannya.`, ITEM_CONSIGNED);
  throw consignedToOther(others[0].name, owner.name);
}
