/**
 * Stock count drafts (PR-13.B3a): a count filled in over several sessions, by people or an agent. A
 * draft moves no stock, posts no journal and takes no SO number.
 *
 * Every change names the version it was made on and raises it, so of two changes made on the same
 * version one is refused. A discarded draft keeps its lines and can be opened again.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { businessDayOf } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import type { CreateOpnameDraftSchema, UpdateOpnameDraftSchema } from '../../utils/schemas';
import { opnameStockChanged } from './opnameSubmit';
import { qtyAsOf } from './stockAsOf';

type Tx = Prisma.TransactionClient;
type DraftLine = z.infer<typeof CreateOpnameDraftSchema>['items'][number];

export const OPNAME_DRAFT_STATUSES = ['Draft', 'Posted', 'Discarded'] as const;
export type OpnameDraftStatus = (typeof OPNAME_DRAFT_STATUSES)[number];

/** Error code (409): the warehouse already has an open count draft. */
export const OPNAME_DRAFT_EXISTS = 'OPNAME_DRAFT_EXISTS';
/** Error code (409): the draft changed since the version the request names; read it again. */
export const OPNAME_DRAFT_CHANGED = 'OPNAME_DRAFT_CHANGED';
/** Error code (409): the draft is posted, or discarded and not being opened again. */
export const OPNAME_DRAFT_NOT_EDITABLE = 'OPNAME_DRAFT_NOT_EDITABLE';

const notFound = () => new BusinessError('Draf opname tidak ditemukan.', undefined, 404);

/**
 * Checks that the warehouse can take an open draft. Its row stays locked until commit, so two drafts
 * opened at once take turns here; the partial unique index on open drafts is the backstop.
 */
async function claimWarehouse(tx: Tx, warehouseId: string): Promise<void> {
  const [warehouse] = await tx.$queryRaw<{ name: string; is_active: boolean }[]>`
    SELECT name, is_active FROM warehouses WHERE id = ${warehouseId} FOR NO KEY UPDATE`;
  if (!warehouse) throw new BusinessError('Gudang opname tidak ditemukan.');
  if (!warehouse.is_active) throw new BusinessError('Gudang tidak aktif.');
  const open = await tx.stockOpnameDraft.findFirst({ where: { warehouseId, status: 'Draft' }, select: { draftNumber: true } });
  if (open) {
    throw new BusinessError(
      `Gudang ${warehouse.name} masih punya draf opname terbuka (${open.draftNumber}). Lanjutkan atau buang draf itu dulu.`,
      OPNAME_DRAFT_EXISTS,
      409,
    );
  }
}

async function assertItemsExist(tx: Tx, lines: readonly DraftLine[]): Promise<void> {
  const itemIds = lines.map((l) => l.itemId);
  const found = await tx.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true } });
  const known = new Set(found.map((i) => i.id));
  const missing = itemIds.find((id) => !known.has(id));
  if (missing) throw new BusinessError(`Item dengan ID ${missing} tidak ditemukan.`);
}

export async function createOpnameDraft(tx: Tx, body: z.infer<typeof CreateOpnameDraftSchema>, userId: string) {
  await claimWarehouse(tx, body.warehouseId);
  await assertItemsExist(tx, body.items);
  const date = new Date(body.date);
  const draft = await tx.stockOpnameDraft.create({
    data: {
      draftNumber: await generateDocumentNumber(tx, 'DSO', date, ''),
      date,
      warehouseId: body.warehouseId,
      notes: body.notes || null,
      createdById: userId,
      items: { create: body.items.map((l) => ({ itemId: l.itemId, actualStock: l.actualStock, expectedSystemStock: l.expectedSystemStock, notes: l.notes || null })) },
    },
  });
  return opnameDraftView(tx, draft.id);
}

/** Why a change matched no row: the draft is gone, is not in one of `editable`, or has another version. */
async function refuseChange(tx: Tx, id: string, editable: readonly OpnameDraftStatus[]): Promise<never> {
  const draft = await tx.stockOpnameDraft.findUnique({ where: { id }, select: { draftNumber: true, status: true, version: true } });
  if (!draft) throw notFound();
  if (!(editable as readonly string[]).includes(draft.status)) {
    throw new BusinessError(
      draft.status === 'Posted'
        ? `Draf opname ${draft.draftNumber} sudah diposting, jadi tidak bisa diubah.`
        : `Draf opname ${draft.draftNumber} sudah dibuang. Buka lagi draf itu dulu untuk mengubahnya.`,
      OPNAME_DRAFT_NOT_EDITABLE,
      409,
    );
  }
  throw new BusinessError(
    `Draf opname ${draft.draftNumber} sudah berubah (sekarang versi ${draft.version}). Baca ulang drafnya, lalu ulangi perubahan Anda.`,
    OPNAME_DRAFT_CHANGED,
    409,
  );
}

/** Adds or replaces the lines sent; the others stay. A line sent without `notes` keeps the note it had. */
async function saveLines(tx: Tx, draftId: string, lines: readonly DraftLine[], removedIds: readonly string[]): Promise<void> {
  await assertItemsExist(tx, lines);
  const itemId = { in: [...removedIds, ...lines.map((l) => l.itemId)] };
  const old = await tx.stockOpnameDraftItem.findMany({ where: { draftId, itemId }, select: { itemId: true, notes: true } });
  const oldNotes = new Map(old.map((l) => [l.itemId, l.notes]));
  await tx.stockOpnameDraftItem.deleteMany({ where: { draftId, itemId } });
  await tx.stockOpnameDraftItem.createMany({
    data: lines.map((l) => ({
      draftId, itemId: l.itemId, actualStock: l.actualStock, expectedSystemStock: l.expectedSystemStock,
      notes: l.notes === undefined ? oldNotes.get(l.itemId) ?? null : l.notes || null,
    })),
  });
}

export async function updateOpnameDraft(tx: Tx, id: string, body: z.infer<typeof UpdateOpnameDraftSchema>, userId: string) {
  const editable: OpnameDraftStatus[] = body.bukaLagi ? ['Draft', 'Discarded'] : ['Draft'];
  if (body.bukaLagi) {
    const draft = await tx.stockOpnameDraft.findUnique({ where: { id }, select: { status: true, warehouseId: true } });
    if (draft?.status === 'Discarded') await claimWarehouse(tx, draft.warehouseId);
  }
  // First write: it locks the draft, so of two changes on one version the second matches no row.
  const { count } = await tx.stockOpnameDraft.updateMany({
    where: { id, version: body.versi, status: { in: editable } },
    data: {
      status: 'Draft', version: { increment: 1 }, updatedById: userId,
      ...(body.date !== undefined && { date: new Date(body.date) }),
      ...(body.notes !== undefined && { notes: body.notes || null }),
    },
  });
  if (count === 0) return refuseChange(tx, id, editable);
  if (body.items?.length || body.hapusItemIds?.length) await saveLines(tx, id, body.items ?? [], body.hapusItemIds ?? []);
  return opnameDraftView(tx, id);
}

/** Only the status changes: the lines may be hours of counting, and an agent discards without approval. */
export async function discardOpnameDraft(tx: Tx, id: string, userId: string) {
  const { count } = await tx.stockOpnameDraft.updateMany({
    where: { id, status: 'Draft' },
    data: { status: 'Discarded', version: { increment: 1 }, updatedById: userId },
  });
  if (count === 0) return refuseChange(tx, id, ['Draft']);
  return tx.stockOpnameDraft.findUniqueOrThrow({ where: { id }, select: { id: true, draftNumber: true, status: true, version: true } });
}

async function userNames(db: Tx, ids: readonly (string | null)[]): Promise<Map<string, string>> {
  const users = await db.user.findMany({ where: { id: { in: ids.filter((i): i is string => i !== null) } }, select: { id: true, fullName: true } });
  return new Map(users.map((u) => [u.id, u.fullName]));
}

const DRAFT_WAREHOUSE = { select: { id: true, code: true, name: true } } as const;

/** One page of drafts, newest first. Without a status the discarded ones are left out. */
export async function listOpnameDrafts(db: Tx, q: { status?: OpnameDraftStatus; warehouseId?: string; skip: number; take: number }) {
  const where: Prisma.StockOpnameDraftWhereInput = { status: q.status ?? { not: 'Discarded' }, warehouseId: q.warehouseId };
  const [rows, total] = await Promise.all([
    db.stockOpnameDraft.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: q.skip, take: q.take,
      include: { warehouse: DRAFT_WAREHOUSE, _count: { select: { items: true } } },
    }),
    db.stockOpnameDraft.count({ where }),
  ]);
  const names = await userNames(db, rows.flatMap((r) => [r.createdById, r.updatedById]));
  const data = rows.map(({ version, _count, ...r }) => ({
    ...r, versi: version, jumlahBaris: _count.items,
    createdBy: names.get(r.createdById) ?? null, updatedBy: names.get(r.updatedById ?? '') ?? null,
  }));
  return { data, total };
}

/**
 * A draft with the system stock as of its date worked out again for every line. A line is `berubah`
 * when that stock is no longer the one it was counted against (expectedSystemStock, the old value;
 * systemStock is the new one). Changed lines come first, then by item code. A posted draft is not
 * compared: its own adjustment is in the stock. `page` returns one page of the lines.
 */
export async function opnameDraftView(db: Tx, id: string, page?: { page: number; limit: number; skip: number }) {
  const draft = await db.stockOpnameDraft.findUnique({
    where: { id },
    include: {
      warehouse: DRAFT_WAREHOUSE,
      items: { include: { item: { select: { code: true, name: true, unit: true } } }, orderBy: { item: { code: 'asc' } } },
    },
  });
  if (!draft) throw notFound();
  const { version, items: lines, ...header } = draft;
  const compared = draft.status !== 'Posted';
  const stock = compared
    ? await qtyAsOf(db, { warehouseId: draft.warehouseId, itemIds: lines.map((l) => l.itemId), day: businessDayOf(draft.date) })
    : new Map<string, Decimal>();
  const names = await userNames(db, [draft.createdById, draft.updatedById]);

  const rows = lines.map((l) => {
    const system = stock.get(l.itemId);
    return {
      itemId: l.itemId, ...l.item,
      actualStock: l.actualStock.toNumber(),
      expectedSystemStock: l.expectedSystemStock.toNumber(),
      systemStock: system?.toNumber() ?? null,
      berubah: system !== undefined && opnameStockChanged(system, l.expectedSystemStock.toString()),
      recheckedAt: l.recheckedAt, notes: l.notes,
    };
  });
  const changed = rows.filter((r) => r.berubah);
  const sorted = [...changed, ...rows.filter((r) => !r.berubah)];
  return {
    ...header, versi: version,
    createdBy: names.get(draft.createdById) ?? null, updatedBy: names.get(draft.updatedById ?? '') ?? null,
    jumlahBaris: rows.length, jumlahBerubah: changed.length,
    ...(page && { page: page.page, limit: page.limit, total: rows.length }),
    items: page ? sorted.slice(page.skip, page.skip + page.limit) : sorted,
  };
}
