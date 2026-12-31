// The item that holds one Customer's consigned stock of a base item (rule 21): one variant per base item and owner.
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { ITEM_CONSIGNED } from './inventory/consignmentGuard';

type Tx = Prisma.TransactionClient;

/** Error code (400): the party named as owner does not exist, is not active or is not a Customer. */
export const CONSIGNMENT_OWNER_INVALID = 'CONSIGNMENT_OWNER_INVALID';

export interface ConsignmentItem {
  id: string;
  name: string;
  /** The Customer whose goods the item holds; null for own goods. */
  consignmentOwnerId: string | null;
}

/** The Customer whose goods are counted, also one who is no longer active: the stock is still here. */
export async function consignmentOwner(db: Pick<Tx, 'party'>, ownerId: string): Promise<{ id: string; name: string; isActive: boolean }> {
  const party = await db.party.findUnique({ where: { id: ownerId }, select: { id: true, name: true, partyType: true, isActive: true } });
  if (!party) throw new BusinessError('Customer pemilik titipan tidak ditemukan.', CONSIGNMENT_OWNER_INVALID);
  if (party.partyType !== 'Customer' && party.partyType !== 'Both') {
    throw new BusinessError(`'${party.name}' bukan Customer. Barang titipan hanya bisa milik Customer.`, CONSIGNMENT_OWNER_INVALID);
  }
  return { id: party.id, name: party.name, isActive: party.isActive };
}

/** The Customer whose goods are received or processed. */
export async function assertConsignmentOwner(db: Pick<Tx, 'party'>, ownerId: string): Promise<{ id: string; name: string }> {
  const { isActive, ...owner } = await consignmentOwner(db, ownerId);
  if (!isActive) throw new BusinessError(`Customer '${owner.name}' tidak aktif.`, CONSIGNMENT_OWNER_INVALID);
  return owner;
}

export const consignedToOther = (itemName: string, ownerName: string): BusinessError =>
  new BusinessError(`'${itemName}' adalah barang titipan Customer lain, bukan milik ${ownerName}.`, ITEM_CONSIGNED);

export const consignmentVariantName = (baseName: string, ownerName: string): string => `${baseName} (Titipan: ${ownerName})`;

/** `<base code>-T<n>`, n the lowest no item uses. */
async function freeVariantCode(tx: Tx, baseCode: string): Promise<string> {
  const prefix = `${baseCode}-T`;
  const used = await tx.inventoryItem.findMany({ where: { code: { startsWith: prefix } }, select: { code: true } });
  const taken = new Set(used.map((i) => i.code));
  let n = 1;
  while (taken.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

/**
 * The owner's variant per given item, made when it does not exist yet; an item that already is the
 * owner's variant stands for itself. Refuses another Customer's variant. Take the document number (or the
 * run row) before this and the item locks after it: the lock that keeps two documents from making the
 * same variant is held to the end of the transaction.
 */
export async function consignmentVariantsInTx(
  tx: Tx, { itemIds, ownerId }: { itemIds: Iterable<string>; ownerId: string },
): Promise<Map<string, ConsignmentItem>> {
  const owner = await assertConsignmentOwner(tx, ownerId);
  const variants = new Map<string, ConsignmentItem>();
  for (const itemId of [...new Set(itemIds)].sort()) {
    variants.set(itemId, await variantOf(tx, itemId, owner));
  }
  return variants;
}

const VARIANT = { id: true, name: true, consignmentOwnerId: true } as const;

async function variantOf(tx: Tx, itemId: string, owner: { id: string; name: string }): Promise<ConsignmentItem> {
  const base = await tx.inventoryItem.findUnique({ where: { id: itemId } });
  if (!base) throw new BusinessError('Item barang titipan tidak ditemukan.');
  if (base.consignmentOwnerId === owner.id) return { id: base.id, name: base.name, consignmentOwnerId: owner.id };
  if (base.consignmentOwnerId) throw consignedToOther(base.name, owner.name);

  const existing = () => tx.inventoryItem.findFirst({ where: { baseItemId: base.id, consignmentOwnerId: owner.id }, select: VARIANT });
  const found = await existing();
  if (found) return found;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('consignment_variant'), hashtext(${base.id}))`;
  const meanwhile = await existing();
  if (meanwhile) return meanwhile;
  if (!base.isActive) throw new BusinessError(`Item '${base.name}' tidak aktif.`);
  return tx.inventoryItem.create({
    data: {
      code: await freeVariantCode(tx, base.code), name: consignmentVariantName(base.name, owner.name),
      unit: base.unit, category: base.category, accountId: base.accountId, vatStatus: base.vatStatus, isDummy: base.isDummy,
      baseItemId: base.id, consignmentOwnerId: owner.id,
    },
    select: VARIANT,
  });
}

/** Finds or creates the variant of one base item ("<base item> (Titipan: <Customer>)"). */
export async function consignmentVariantInTx(
  tx: Tx, { baseItemId, ownerId }: { baseItemId: string; ownerId: string },
): Promise<{ itemId: string }> {
  const variants = await consignmentVariantsInTx(tx, { itemIds: [baseItemId], ownerId });
  return { itemId: variants.get(baseItemId)!.id };
}

/** The ids among `itemIds` that hold a Customer's goods. */
export async function consignedItemIds(db: Pick<Tx, 'inventoryItem'>, itemIds: Iterable<string>): Promise<Set<string>> {
  const rows = await db.inventoryItem.findMany({
    where: { id: { in: [...new Set(itemIds)] }, consignmentOwnerId: { not: null } }, select: { id: true },
  });
  return new Set(rows.map((i) => i.id));
}
