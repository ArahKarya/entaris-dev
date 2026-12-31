/**
 * Stock count drafts (PR-13.B3a): a count filled in over several sessions, by people or an agent. A
 * draft moves no stock, posts no journal and takes no SO number.
 *
 * Every change names the version it was made on and raises it, so of two changes made on the same
 * version one is refused. Nothing counted is lost: a discarded draft keeps its lines and can be opened
 * again, and the lines a change replaces or removes stay in the draft's history (kembalikanVersi). Each
 * line names who last added or changed it, since anyone with the right may change someone else's draft;
 * confirming a count is not counting, so that name stays.
 * Posting a draft and confirming a line whose stock changed: opnameDraftPost.ts.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { businessDayOf } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import type { CreateOpnameDraftSchema, UpdateOpnameDraftSchema } from '../../utils/schemas';
import { splitCountDifference } from './countSplit';
import { countLimits } from './opnameLimit';
import { assertCountedItems, OWNER_PARTY } from './opnameOwner';
import { closeDraftRequests, latestRequests, lockDraftRequests } from './opnameRequests';
import { opnameStockChanged } from './opnameSubmit';
import { qtyAsOf } from './stockAsOf';

type Tx = Prisma.TransactionClient;
type DraftLine = z.infer<typeof CreateOpnameDraftSchema>['items'][number];

export const OPNAME_DRAFT_STATUSES = ['Draft', 'Posted', 'Discarded'] as const;
export type OpnameDraftStatus = (typeof OPNAME_DRAFT_STATUSES)[number];

/** Error code (409): the warehouse already has an open count draft of the same owner. */
export const OPNAME_DRAFT_EXISTS = 'OPNAME_DRAFT_EXISTS';
/** Error code (409): the draft changed since the version the request names; read it again. */
export const OPNAME_DRAFT_CHANGED = 'OPNAME_DRAFT_CHANGED';
/** Error code (409): the draft is posted, or discarded and not being opened again. */
export const OPNAME_DRAFT_NOT_EDITABLE = 'OPNAME_DRAFT_NOT_EDITABLE';

/**
 * Old lines kept per draft. Without a limit a client that repeats changes fills the table; a real count
 * stays far below it. Bringing lines back may go to twice this, so the last changes can still be undone.
 */
export const OPNAME_DRAFT_MAX_HISTORY = 50_000;

const notFound = () => new BusinessError('Draft opname tidak ditemukan.', undefined, 404);

/**
 * Checks that the warehouse can take an open draft of this owner. Its row stays locked until commit, so two drafts
 * opened at once take turns here; the partial unique index on open drafts is the backstop.
 */
async function claimWarehouse(tx: Tx, warehouseId: string, ownerPartyId: string | null): Promise<void> {
  const [warehouse] = await tx.$queryRaw<{ name: string; is_active: boolean }[]>`
    SELECT name, is_active FROM warehouses WHERE id = ${warehouseId} FOR NO KEY UPDATE`;
  if (!warehouse) throw new BusinessError('Gudang opname tidak ditemukan.');
  if (!warehouse.is_active) throw new BusinessError('Gudang tidak aktif.');
  const open = await tx.stockOpnameDraft.findFirst({ where: { warehouseId, ownerPartyId, status: 'Draft' }, select: { draftNumber: true } });
  if (open) {
    throw new BusinessError(
      `Gudang ${warehouse.name} masih punya draft opname terbuka (${open.draftNumber}). Lanjutkan atau buang draft itu dulu.`,
      OPNAME_DRAFT_EXISTS,
      409,
    );
  }
}

const assertLines = (tx: Tx, lines: readonly DraftLine[], ownerPartyId: string | null): Promise<void> => assertCountedItems(tx, lines.map((l) => l.itemId), ownerPartyId);

export async function createOpnameDraft(tx: Tx, body: z.infer<typeof CreateOpnameDraftSchema>, userId: string) {
  const ownerPartyId = body.ownerPartyId ?? null;
  await claimWarehouse(tx, body.warehouseId, ownerPartyId);
  await assertLines(tx, body.items, ownerPartyId);
  const date = new Date(body.date);
  const draft = await tx.stockOpnameDraft.create({
    data: {
      draftNumber: await generateDocumentNumber(tx, 'DSO', date, ''),
      date,
      warehouseId: body.warehouseId,
      ownerPartyId,
      notes: body.notes || null,
      createdById: userId,
      items: { create: body.items.map((l) => ({ itemId: l.itemId, actualStock: l.actualStock, expectedSystemStock: l.expectedSystemStock, notes: l.notes || null, reason: l.reason || null, changedById: userId })) },
    },
  });
  return opnameDraftView(tx, draft.id);
}

/** Why a change matched no row: the draft is gone, is not in one of `editable`, or has another version. */
export async function refuseChange(tx: Tx, id: string, editable: readonly OpnameDraftStatus[]): Promise<never> {
  const draft = await tx.stockOpnameDraft.findUnique({ where: { id }, select: { draftNumber: true, status: true, version: true } });
  if (!draft) throw notFound();
  if (!(editable as readonly string[]).includes(draft.status)) {
    throw new BusinessError(
      draft.status === 'Posted'
        ? `Draft opname ${draft.draftNumber} sudah diposting, jadi tidak bisa diubah.`
        : `Draft opname ${draft.draftNumber} sudah dibuang. Buka lagi draft itu dulu untuk mengubahnya.`,
      OPNAME_DRAFT_NOT_EDITABLE,
      409,
    );
  }
  throw new BusinessError(
    `Draft opname ${draft.draftNumber} sudah berubah (sekarang versi ${draft.version}). Baca ulang draftnya, lalu ulangi perubahan Anda.`,
    OPNAME_DRAFT_CHANGED,
    409,
  );
}

type Quantity = number | Prisma.Decimal;
interface StoredLine {
  itemId: string;
  actualStock: Quantity;
  expectedSystemStock: Quantity;
  recheckedAt?: Date | null;
  notes?: string | null;
  /** Why the difference is above the normal limit; left out keeps what the line has. */
  reason?: string | null;
  /** Whose count it is, when not that of the person making the change. */
  changedById?: string;
}
export interface DraftChange { draftId: string; draftNumber: string; versi: number; userId: string }
interface LineCounts { linesAdded: number; linesChanged: number; linesRemoved: number }

const NO_LINES: LineCounts = { linesAdded: 0, linesChanged: 0, linesRemoved: 0 };

/** Equal once stored: quantities keep 3 decimals. */
const sameQuantity = (a: Quantity, b: Quantity) => new Decimal(a.toString()).toDecimalPlaces(3).equals(new Decimal(b.toString()).toDecimalPlaces(3));

const sameCount = (a: StoredLine, b: StoredLine): boolean => sameQuantity(a.actualStock, b.actualStock) && sameQuantity(a.expectedSystemStock, b.expectedSystemStock);

const sameLine = (a: StoredLine | undefined, b: StoredLine | undefined): boolean => a === b || (!!a && !!b
  && sameCount(a, b)
  && a.recheckedAt?.getTime() === b.recheckedAt?.getTime() && a.notes === b.notes && a.reason === b.reason);

/**
 * Puts `next` in place of the lines of `itemIds`; the other lines stay, and so does a line that is sent
 * as it already is. What was there is kept in the draft's own history in the same transaction: it may be
 * hours of counting, and an agent changes a draft without approval. An item that had no line is kept
 * without quantities, so bringing back that version takes the line away again. A line sent with the count it
 * has, only with another reason or note, is not counted again: who counted it and its confirmation stay.
 */
export async function replaceLines(
  tx: Tx, { draftId, draftNumber, versi, userId }: DraftChange, itemIds: readonly string[], next: readonly StoredLine[], maxHistory = OPNAME_DRAFT_MAX_HISTORY,
): Promise<LineCounts> {
  const old = new Map((await tx.stockOpnameDraftItem.findMany({ where: { draftId, itemId: { in: [...itemIds] } } })).map((l) => [l.itemId, l]));
  const kept = (itemId: string, field: 'notes' | 'reason', sent: string | null | undefined) => (sent === undefined ? old.get(itemId)?.[field] ?? null : sent || null);
  const countOf = (l: StoredLine): Pick<StoredLine, 'recheckedAt' | 'changedById'> => {
    const line = old.get(l.itemId);
    return line && l.recheckedAt === undefined && sameCount(line, l) ? { recheckedAt: line.recheckedAt, changedById: line.changedById } : {};
  };
  const wanted = new Map(next.map((l) => [l.itemId, { ...l, ...countOf(l), notes: kept(l.itemId, 'notes', l.notes), reason: kept(l.itemId, 'reason', l.reason) }]));
  const touched = [...new Set([...old.keys(), ...wanted.keys()])].filter((id) => !sameLine(old.get(id), wanted.get(id)));
  if (touched.length === 0) return NO_LINES;
  if (await tx.stockOpnameDraftItemHistory.count({ where: { draftId } }) + touched.length > maxHistory) {
    throw new BusinessError(
      `Riwayat draft opname ${draftNumber} sudah penuh, jadi barisnya tidak bisa diubah lagi. Hitungannya tetap tersimpan: buang draft ini, lalu lanjutkan di draft baru.`,
      undefined,
      409,
    );
  }
  await tx.stockOpnameDraftItemHistory.createMany({
    data: touched.map((itemId) => {
      const line = old.get(itemId);
      return {
        draftId, itemId, version: versi, actualStock: line?.actualStock, expectedSystemStock: line?.expectedSystemStock,
        recheckedAt: line?.recheckedAt, notes: line?.notes,
      };
    }),
  });
  const written = touched.flatMap((id) => wanted.get(id) ?? []);
  await tx.stockOpnameDraftItem.deleteMany({ where: { draftId, itemId: { in: touched } } });
  await tx.stockOpnameDraftItem.createMany({ data: written.map((l) => ({ ...l, draftId, changedById: l.changedById ?? userId })) });
  const linesAdded = written.filter((l) => !old.has(l.itemId)).length;
  return { linesAdded, linesChanged: written.length - linesAdded, linesRemoved: touched.length - written.length };
}

/** Every line changed from version `target` up to version `now`, as it was at `target`: the first change after it kept that state. */
export async function linesAt(tx: Tx, draftId: string, target: number, now: number) {
  const first = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (item_id) id FROM stock_opname_draft_item_history
    WHERE draft_id = ${draftId} AND version >= ${target} AND version < ${now}
    ORDER BY item_id, version`;
  return tx.stockOpnameDraftItemHistory.findMany({
    where: { id: { in: first.map((r) => r.id) } }, include: { item: { select: { name: true } } }, orderBy: { item: { code: 'asc' } },
  });
}

/**
 * Puts every line changed since `target` back as it was then. The history has no reasons, and the reason of
 * now explains the count of now: a line that gets another count back loses it, so posting asks for one.
 */
async function restoreLines(tx: Tx, change: DraftChange, target: number): Promise<LineCounts> {
  const past = await linesAt(tx, change.draftId, target, change.versi);
  const now = new Map((await tx.stockOpnameDraftItem.findMany({ where: { draftId: change.draftId, itemId: { in: past.map((l) => l.itemId) } } })).map((l) => [l.itemId, l]));
  const lines = past.flatMap(({ itemId, actualStock, expectedSystemStock, recheckedAt, notes }): StoredLine[] => {
    if (!actualStock || !expectedSystemStock) return [];
    const line = { itemId, actualStock, expectedSystemStock, recheckedAt, notes };
    const current = now.get(itemId);
    return [current && sameCount(current, line) ? line : { ...line, reason: null }];
  });
  return replaceLines(tx, change, past.map((l) => l.itemId), lines, 2 * OPNAME_DRAFT_MAX_HISTORY);
}

export async function updateOpnameDraft(tx: Tx, id: string, body: z.infer<typeof UpdateOpnameDraftSchema>, userId: string) {
  const editable: OpnameDraftStatus[] = body.bukaLagi ? ['Draft', 'Discarded'] : ['Draft'];
  const before = await tx.stockOpnameDraft.findFirst({ where: { id, version: body.versi } });
  if (!before) return refuseChange(tx, id, editable);
  if (body.bukaLagi && before.status === 'Discarded') await claimWarehouse(tx, before.warehouseId, before.ownerPartyId);
  // First write: it locks the draft, so of two changes on one version the second matches no row.
  const { count } = await tx.stockOpnameDraft.updateMany({
    where: { id, version: body.versi, status: { in: editable } },
    data: {
      status: 'Draft', version: { increment: 1 }, updatedById: userId, lastError: null,
      ...(body.date !== undefined && { date: new Date(body.date) }),
      ...(body.notes !== undefined && { notes: body.notes || null }),
    },
  });
  if (count === 0) return refuseChange(tx, id, editable);
  const change = { draftId: id, draftNumber: before.draftNumber, versi: body.versi, userId };
  const lines = body.items ?? [];
  const sent = lines.map((l) => l.itemId);
  let counts = NO_LINES;
  if (body.kembalikanVersi !== undefined) {
    counts = await restoreLines(tx, change, body.kembalikanVersi);
  } else if (lines.length || body.hapusItemIds?.length) {
    await assertLines(tx, lines, before.ownerPartyId);
    counts = await replaceLines(tx, change, [...(body.hapusItemIds ?? []), ...sent], lines.map(({ itemId, actualStock, expectedSystemStock, notes, reason }) => ({ itemId, actualStock, expectedSystemStock, notes, reason })));
  }
  const previousDate = body.date !== undefined && new Date(body.date).getTime() !== before.date.getTime() ? before.date : null;
  if (previousDate || Object.values(counts).some((n) => n > 0)) {
    await tx.stockOpnameDraftChange.create({ data: { draftId: id, version: body.versi, changedById: userId, previousDate, ...counts } });
  }
  return changedLinesView(tx, id, sent);
}

/** Only the status changes: the lines may be hours of counting, and an agent discards without approval. */
export async function discardOpnameDraft(tx: Tx, id: string, versi: number, userId: string) {
  await lockDraftRequests(tx, id);
  const { count } = await tx.stockOpnameDraft.updateMany({
    where: { id, version: versi, status: 'Draft' },
    data: { status: 'Discarded', version: { increment: 1 }, updatedById: userId },
  });
  if (count === 0) return refuseChange(tx, id, ['Draft']);
  await closeDraftRequests(tx, id, { userId, note: 'Draft opname ini dibuang.' });
  return tx.stockOpnameDraft.findUniqueOrThrow({ where: { id }, select: { id: true, draftNumber: true, status: true, version: true } });
}

export async function userNames(db: Tx, ids: readonly (string | null)[]): Promise<Map<string, string>> {
  const users = await db.user.findMany({ where: { id: { in: [...new Set(ids)].filter((i): i is string => i !== null) } }, select: { id: true, fullName: true } });
  return new Map(users.map((u) => [u.id, u.fullName]));
}

/** Tools that fill in lines; confirming or discarding a count is not filling it in. */
const FILLING_TOOLS = ['opn_draft_create', 'opn_draft_update'];

/** The drafts of which an agent sent lines, as the audit trail recorded it (middleware/auditTrail.ts). */
async function filledThroughAira(db: Tx, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.auditLog.findMany({
    where: {
      entityType: 'stock-opname', entityId: { in: ids }, via: 'mcp',
      OR: FILLING_TOOLS.map((tool) => ({ viaMeta: { path: ['tool'], equals: tool } })),
      NOT: { newValues: { path: ['items'], equals: [] } },
    },
    distinct: ['entityId'], select: { entityId: true },
  });
  return new Set(rows.map((r) => r.entityId));
}

const DRAFT_WAREHOUSE = { select: { id: true, code: true, name: true } } as const;

/** One page of drafts, newest first. Without a status the discarded ones are left out. */
export async function listOpnameDrafts(db: Tx, q: { status?: OpnameDraftStatus; warehouseId?: string; skip: number; take: number }) {
  const where: Prisma.StockOpnameDraftWhereInput = { status: q.status ?? { not: 'Discarded' }, warehouseId: q.warehouseId };
  const [rows, total] = await Promise.all([
    db.stockOpnameDraft.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: q.skip, take: q.take,
      include: { warehouse: DRAFT_WAREHOUSE, ownerParty: OWNER_PARTY, _count: { select: { items: true } } },
    }),
    db.stockOpnameDraft.count({ where }),
  ]);
  const ids = rows.map((r) => r.id);
  const [names, throughAira, requests] = await Promise.all([
    userNames(db, rows.flatMap((r) => [r.createdById, r.updatedById])), filledThroughAira(db, ids), latestRequests(db, ids),
  ]);
  const data = rows.map(({ version, _count, ...r }) => ({
    ...r, versi: version, jumlahBaris: _count.items,
    createdBy: names.get(r.createdById) ?? null, updatedBy: names.get(r.updatedById ?? '') ?? null, lewatAira: throughAira.has(r.id), pengajuan: requests.get(r.id) ?? null,
  }));
  return { data, total };
}

const DRAFT_LINE = { include: { item: { select: { code: true, name: true, unit: true } } }, orderBy: { item: { code: 'asc' } } } as const;
type LineRow = Prisma.StockOpnameDraftItemGetPayload<typeof DRAFT_LINE>;

/**
 * Lines with the system stock as of the draft's date worked out again. A line is `berubah` when that
 * stock is no longer the one it was counted against (expectedSystemStock, the old value; systemStock is
 * the new one). A posted draft is not compared: its own adjustment is in the stock. `limitQty` is the
 * normal shrinkage and `aboveQty` what the difference to the stock of now has above it, which needs a reason.
 */
async function checkedLines(db: Tx, draft: { warehouseId: string; date: Date; status: string }, lines: readonly LineRow[]) {
  const stock = draft.status === 'Posted'
    ? new Map<string, Decimal>()
    : await qtyAsOf(db, { warehouseId: draft.warehouseId, itemIds: lines.map((l) => l.itemId), day: businessDayOf(draft.date) });
  const limits = await countLimits(db, { warehouseId: draft.warehouseId, day: businessDayOf(draft.date), systemStock: stock });
  const names = await userNames(db, lines.map((l) => l.changedById));
  return lines.map((l) => {
    const system = stock.get(l.itemId);
    const limitQty = limits.get(l.itemId)?.limitQty;
    const split = system && limitQty && splitCountDifference({ difference: new Decimal(l.actualStock.toString()).minus(system), value: 0, limitQty });
    return {
      itemId: l.itemId, ...l.item,
      actualStock: l.actualStock.toNumber(),
      expectedSystemStock: l.expectedSystemStock.toNumber(),
      systemStock: system?.toNumber() ?? null,
      berubah: system !== undefined && opnameStockChanged(system, l.expectedSystemStock.toString()),
      limitQty: limitQty?.toNumber() ?? null, aboveQty: split?.aboveQty.toNumber() ?? null, reason: l.reason,
      recheckedAt: l.recheckedAt, notes: l.notes, diubahOleh: names.get(l.changedById) ?? null,
    };
  });
}

/**
 * The answer to a change: the draft's header and only the lines the change sent. The audit trail stores
 * this answer, so a small change on a long draft must not repeat the whole draft there.
 */
export async function changedLinesView(db: Tx, id: string, itemIds: string[]) {
  const { version, items, _count, ...header } = await db.stockOpnameDraft.findUniqueOrThrow({
    where: { id },
    include: { warehouse: DRAFT_WAREHOUSE, ownerParty: OWNER_PARTY, _count: { select: { items: true } }, items: { where: { itemId: { in: itemIds } }, ...DRAFT_LINE } },
  });
  const names = await userNames(db, [header.createdById, header.updatedById]);
  return {
    ...header, versi: version,
    createdBy: names.get(header.createdById) ?? null, updatedBy: names.get(header.updatedById ?? '') ?? null,
    jumlahBaris: _count.items, items: await checkedLines(db, header, items),
  };
}

const HISTORY_SHOWN = 20;

/** The latest changes of the lines or the date; `versi` is the version each was made on, before it. */
async function changeHistory(db: Tx, draftId: string) {
  const [jumlahRiwayat, shown] = await Promise.all([
    db.stockOpnameDraftChange.count({ where: { draftId } }),
    db.stockOpnameDraftChange.findMany({ where: { draftId }, orderBy: { version: 'desc' }, take: HISTORY_SHOWN }),
  ]);
  const names = await userNames(db, shown.map((c) => c.changedById));
  return {
    jumlahRiwayat,
    riwayat: shown.map((c) => ({
      versi: c.version, barisDitambah: c.linesAdded, barisBerubah: c.linesChanged, barisDihapus: c.linesRemoved,
      tanggalSebelumnya: c.previousDate, oleh: names.get(c.changedById) ?? null, pada: c.changedAt,
    })),
  };
}

/**
 * A draft with its lines checked (checkedLines): the changed ones first, then by item code. `page`
 * returns one page of the lines.
 */
export async function opnameDraftView(db: Tx, id: string, page?: { page: number; limit: number; skip: number }) {
  const draft = await db.stockOpnameDraft.findUnique({ where: { id }, include: { warehouse: DRAFT_WAREHOUSE, ownerParty: OWNER_PARTY, items: DRAFT_LINE } });
  if (!draft) throw notFound();
  const { version, items: lines, ...header } = draft;
  const [names, throughAira, requests] = await Promise.all([
    userNames(db, [draft.createdById, draft.updatedById]), filledThroughAira(db, [id]), latestRequests(db, [id]),
  ]);
  const rows = await checkedLines(db, draft, lines);
  const changed = rows.filter((r) => r.berubah);
  const sorted = [...changed, ...rows.filter((r) => !r.berubah)];
  return {
    ...header, versi: version,
    createdBy: names.get(draft.createdById) ?? null, updatedBy: names.get(draft.updatedById ?? '') ?? null, lewatAira: throughAira.has(id), pengajuan: requests.get(id) ?? null,
    jumlahBaris: rows.length, jumlahBerubah: changed.length,
    ...(page && { page: page.page, limit: page.limit, total: rows.length }),
    items: page ? sorted.slice(page.skip, page.skip + page.limit) : sorted,
    ...await changeHistory(db, id),
  };
}
