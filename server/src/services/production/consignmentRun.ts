/**
 * A production run for one Customer (toll processing, rule 21): it takes that Customer's goods and our own
 * supporting materials, and everything it makes, by-products included, is that Customer's. The outputs carry
 * our materials and conversion cost only, so nobody prices them by hand and a by-product is worth Rp 0.
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { assertConsignmentOwner, consignedToOther, consignmentVariantsInTx } from '../consignmentVariant';
import { ITEM_CONSIGNED } from '../inventory/consignmentGuard';
import { hasManualValuation } from './productionCosting';

type Tx = Prisma.TransactionClient;

/** Error code (400): a run for a Customer takes none of that Customer's goods. */
export const CONSIGNMENT_INPUT_REQUIRED = 'CONSIGNMENT_INPUT_REQUIRED';
/** Error code (400): a run for a Customer with a manual HPP, a typed output price or a by-product value. */
export const CONSIGNMENT_PRICE_NOT_ALLOWED = 'CONSIGNMENT_PRICE_NOT_ALLOWED';

export interface OwnedRunBody {
  consignmentOwnerId?: string | null;
  inputs: ReadonlyArray<{ itemId: string }>;
  outputs: ReadonlyArray<{ itemId: string; unitPrice?: number | null; isByProduct?: boolean }>;
  hppOverride?: number | null;
}

/** Whose goods the run may take and make: the named Customer's, or, without one, only our own. */
async function assertOwners(db: Tx, { consignmentOwnerId, inputs, outputs }: OwnedRunBody): Promise<void> {
  const rows = await db.inventoryItem.findMany({
    where: { id: { in: [...inputs, ...outputs].map((l) => l.itemId) } }, select: { id: true, name: true, consignmentOwnerId: true },
  });
  const items = rows.filter((i) => i.consignmentOwnerId);
  if (!consignmentOwnerId) {
    if (items.length === 0) return;
    throw new BusinessError(
      `Barang titipan Customer hanya bisa diproduksi untuk pemiliknya: ${items.map((i) => i.name).join(', ')}. Pilih Customer pemiliknya di data produksi.`,
      ITEM_CONSIGNED,
    );
  }
  const owner = await assertConsignmentOwner(db, consignmentOwnerId);
  const foreign = items.find((i) => i.consignmentOwnerId !== owner.id);
  if (foreign) throw consignedToOther(foreign.name, owner.name);
  const theirs = new Set(items.map((i) => i.id));
  if (!inputs.some((l) => theirs.has(l.itemId))) {
    throw new BusinessError(
      `Produksi untuk Customer ${owner.name} harus memakai minimal satu bahan titipan Customer itu.`, CONSIGNMENT_INPUT_REQUIRED,
    );
  }
}

/** Call it on the prices the user typed: an edit first drops the back-filled ones its form sent back. */
export function assertNoConsignedPrices(body: OwnedRunBody): void {
  if (!body.consignmentOwnerId) return;
  if (!hasManualValuation(body) && !body.outputs.some((o) => o.isByProduct && (o.unitPrice ?? 0) > 0)) return;
  throw new BusinessError(
    'Hasil produksi barang titipan tidak boleh diberi harga: nilainya hanya bahan milik sendiri dan biaya konversi, dan produk samping bernilai Rp 0.',
    CONSIGNMENT_PRICE_NOT_ALLOWED,
  );
}

/** A run for a Customer needs no by-product value: one left out is Rp 0, the only value it may have. */
export function withFreeByProducts<T extends OwnedRunBody>(body: T): T {
  if (!body.consignmentOwnerId) return body;
  return { ...body, outputs: body.outputs.map((o) => (o.isByProduct ? { ...o, unitPrice: o.unitPrice ?? 0 } : o)) };
}

/** Every check of the owner of a run, before it is saved as a draft, queued or estimated. Read-only. */
export async function assertConsignmentRun(db: Tx, body: OwnedRunBody): Promise<void> {
  await assertOwners(db, body);
  assertNoConsignedPrices(body);
}

/**
 * The run with its outputs on the owner's variants, made when missing; unchanged without an owner. Call it
 * after the run's number or row is locked and before its items are.
 */
export async function withConsignedOutputs<T extends OwnedRunBody>(tx: Tx, body: T): Promise<T> {
  await assertOwners(tx, body);
  if (!body.consignmentOwnerId) return body;
  const variants = await consignmentVariantsInTx(tx, { itemIds: body.outputs.map((o) => o.itemId), ownerId: body.consignmentOwnerId });
  return withFreeByProducts({ ...body, outputs: body.outputs.map((o) => ({ ...o, itemId: variants.get(o.itemId)!.id })) });
}

/** The output lines on the owner's variants as far as they exist, without making any: what an edit that is only queued is compared by. */
export async function onKnownVariants<T extends { itemId: string }>(db: Tx, outputs: readonly T[], ownerId: string | null): Promise<T[]> {
  if (!ownerId) return [...outputs];
  const variants = await db.inventoryItem.findMany({
    where: { baseItemId: { in: outputs.map((o) => o.itemId) }, consignmentOwnerId: ownerId }, select: { id: true, baseItemId: true },
  });
  const byBase = new Map(variants.map((v) => [v.baseItemId, v.id]));
  return outputs.map((o) => ({ ...o, itemId: byBase.get(o.itemId) ?? o.itemId }));
}
