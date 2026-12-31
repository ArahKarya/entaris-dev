/**
 * Posting a stock count draft (PR-13.B3b), through the same submitOpnameInTx as POST /stock-opname.
 *
 * Only the version the sender names is posted: whoever approved it never posts lines they did not see.
 * A line whose system stock moved since it was counted stops the posting; the draft stays open and its
 * author either confirms the count (recheckOpnameDraft) or counts again (updateOpnameDraft).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { businessDayOf } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import type { RecheckOpnameDraftSchema } from '../../utils/schemas';
import { changedLinesView, linesAt, OPNAME_DRAFT_CHANGED, OPNAME_DRAFT_NOT_EDITABLE, refuseChange, replaceLines, userNames } from './opnameDraft';
import { closeDraftRequests, lockDraftRequests } from './opnameRequests';
import {
  changedLines, checkOpnameInTx, OpnameStockChangedError, opnameStockChanged, submitOpnameInTx, type CheckedOpname, type OpnameStockChange,
} from './opnameSubmit';
import { qtyAsOf } from './stockAsOf';

type Tx = Prisma.TransactionClient;
/** A draft with its lines in the order they are posted. */
export const DRAFT_TO_POST = { items: { orderBy: { item: { code: 'asc' } } } } satisfies Prisma.StockOpnameDraftInclude;
type DraftWithLines = Prisma.StockOpnameDraftGetPayload<{ include: typeof DRAFT_TO_POST }>;

/** Error code (409): the system stock of the listed lines is no longer the one they were counted against. */
export const OPNAME_DRAFT_RECHECK_REQUIRED = 'OPNAME_DRAFT_RECHECK_REQUIRED';

/** Lines listed in a refusal; opn_draft_get shows all of them. */
const LISTED_LINES = 100;

/** A refusal whose answer also says what to look at. */
export class OpnameDraftRefusal extends BusinessError {
  constructor(message: string, code: string, readonly details: Record<string, unknown>) {
    super(message, code, 409);
    this.name = 'OpnameDraftRefusal';
  }
}

interface RecheckLine extends OpnameStockChange { actualStock: string }

const recheckRequired = (message: string, lines: readonly RecheckLine[]) =>
  new OpnameDraftRefusal(message, OPNAME_DRAFT_RECHECK_REQUIRED, { jumlahBerubah: lines.length, items: lines.slice(0, LISTED_LINES) });

interface Counted { actualStock: string; expectedSystemStock: string }
interface ChangedLine { itemId: string; itemName: string; sebelum: Counted | null; sekarang: Counted | null; diubahOleh: string | null }

const counted = (l: { actualStock: Prisma.Decimal | null; expectedSystemStock: Prisma.Decimal | null } | undefined): Counted | null =>
  (l?.actualStock && l.expectedSystemStock ? { actualStock: l.actualStock.toString(), expectedSystemStock: l.expectedSystemStock.toString() } : null);

/** The lines that are not as they were at version `since`, and the count date of then when it was another one. */
async function changesSince(tx: Tx, { id: draftId, version }: { id: string; version: number }, since: number): Promise<{ lines: ChangedLine[]; previousDate: string | null }> {
  const past = await linesAt(tx, draftId, since, version);
  const now = new Map((await tx.stockOpnameDraftItem.findMany({ where: { draftId, itemId: { in: past.map((l) => l.itemId) } } })).map((l) => [l.itemId, l]));
  // Not the line's changedById: a line that was only confirmed still names who counted it.
  const changes = await tx.stockOpnameDraftChange.findMany({ where: { draftId, version: { gte: since } }, orderBy: { version: 'asc' } });
  const changedBy = new Map(changes.map((c) => [c.version, c.changedById]));
  const touched = await tx.stockOpnameDraftItemHistory.groupBy({ by: ['itemId'], where: { draftId, version: { gte: since } }, _max: { version: true } });
  const lastBy = new Map(touched.map((t) => [t.itemId, changedBy.get(t._max.version!)]));
  const names = await userNames(tx, [...changedBy.values()]);
  const dated = changes.find((c) => c.previousDate);
  const lines = past.map((l) => {
    const current = now.get(l.itemId);
    return { itemId: l.itemId, itemName: l.item.name, sebelum: counted(l), sekarang: counted(current), diubahOleh: (current && names.get(lastBy.get(l.itemId) ?? '')) ?? null };
  });
  return {
    lines: lines.filter((l) => JSON.stringify(l.sebelum) !== JSON.stringify(l.sekarang)),
    previousDate: dated?.previousDate ? businessDayOf(dated.previousDate) : null,
  };
}

const NAMED_CHANGES = 5;

function changeText({ itemName, sebelum, sekarang }: ChangedLine): string {
  if (!sekarang) return `${itemName}: dihapus`;
  if (!sebelum) return `${itemName}: ditambah ${sekarang.actualStock}`;
  return sebelum.actualStock === sekarang.actualStock
    ? `${itemName}: stok sistem ${sebelum.expectedSystemStock} menjadi ${sekarang.expectedSystemStock}`
    : `${itemName}: ${sebelum.actualStock} menjadi ${sekarang.actualStock}`;
}

/** Why version `versi` was not taken; for an older one with what changed since, because that is what nobody agreed to yet. */
async function refuseVersion(tx: Tx, id: string, versi: number): Promise<never> {
  const draft = await tx.stockOpnameDraft.findUnique({ where: { id } });
  if (draft?.status === 'Posted' && draft.postedOpnameId) {
    const opname = await tx.stockOpname.findUnique({ where: { id: draft.postedOpnameId }, select: { opnameNumber: true } });
    throw new OpnameDraftRefusal(
      `Draft opname ${draft.draftNumber} sudah diposting sebagai stok opname ${opname?.opnameNumber ?? '-'}.`, OPNAME_DRAFT_NOT_EDITABLE,
      { postedOpnameId: draft.postedOpnameId, opnameNumber: opname?.opnameNumber ?? null },
    );
  }
  if (draft?.status !== 'Draft' || draft.version <= versi) return refuseChange(tx, id, ['Draft']);
  const { lines, previousDate } = await changesSince(tx, draft, versi);
  const date = businessDayOf(draft.date);
  const texts = [...(previousDate && previousDate !== date ? [`tanggal opname ${previousDate} menjadi ${date}`] : []), ...lines.map(changeText)];
  if (texts.length === 0) return refuseChange(tx, id, ['Draft']);
  const shown = texts.slice(0, NAMED_CHANGES).join(', ') + (texts.length > NAMED_CHANGES ? `, dan ${texts.length - NAMED_CHANGES} lainnya` : '');
  throw new OpnameDraftRefusal(
    `Draft opname ${draft.draftNumber} sudah berubah sejak versi ${versi}, sekarang versi ${draft.version} (${shown}). Tidak ada yang diposting. Periksa perubahannya, lalu posting versi yang baru.`,
    OPNAME_DRAFT_CHANGED,
    { versi: draft.version, tanggalSebelumnya: previousDate, jumlahPerubahan: lines.length, perubahan: lines.slice(0, LISTED_LINES) },
  );
}

/** What POST /stock-opname would be sent for the same count. */
export const opnameBodyOf = (draft: DraftWithLines): Parameters<typeof submitOpnameInTx>[1] => ({
  date: businessDayOf(draft.date),
  warehouseId: draft.warehouseId,
  ownerPartyId: draft.ownerPartyId,
  notes: draft.notes,
  items: draft.items.map((l) => ({ itemId: l.itemId, actualStock: l.actualStock.toNumber(), expectedSystemStock: l.expectedSystemStock.toNumber(), notes: l.notes, reason: l.reason })),
});

/** Runs `work` with the count of the draft; a stock that moved is answered with the lines to count again. */
async function withCount<T>(draft: DraftWithLines, work: (body: ReturnType<typeof opnameBodyOf>) => Promise<T>): Promise<T> {
  if (draft.items.length === 0) throw new BusinessError(`Draft opname ${draft.draftNumber} belum punya baris untuk diposting.`);
  try {
    return await work(opnameBodyOf(draft));
  } catch (error) {
    if (!(error instanceof OpnameStockChangedError)) throw error;
    const actual = new Map(draft.items.map((l) => [l.itemId, l.actualStock.toString()]));
    throw recheckRequired(
      `Stok sistem ${error.items.length} item berubah sejak dihitung (${changedLines(error.items)}), jadi draft opname ${draft.draftNumber} belum diposting. Untuk tiap barisnya, pastikan hitungan fisiknya masih benar atau hitung ulang, lalu posting lagi.`,
      error.items.map((i) => ({ ...i, actualStock: actual.get(i.itemId)! })),
    );
  }
}

/** Version `versi` of an open draft with every check of a posting passed, and nothing posted. The draft stays locked. */
export async function checkedDraft(tx: Tx, id: string, versi: number, userId: string): Promise<{ draftNumber: string; body: ReturnType<typeof opnameBodyOf>; checked: CheckedOpname }> {
  const { count } = await tx.stockOpnameDraft.updateMany({ where: { id, version: versi, status: 'Draft' }, data: { lastError: null } });
  if (count === 0) return refuseVersion(tx, id, versi);
  const draft = await tx.stockOpnameDraft.findUniqueOrThrow({ where: { id }, include: DRAFT_TO_POST });
  return withCount(draft, async (body) => ({ draftNumber: draft.draftNumber, body, checked: await checkOpnameInTx(tx, body, userId) }));
}

/** Posts version `versi` of an open draft as a stock count. All or nothing: refused, the draft is as it was. */
export async function postOpnameDraft(tx: Tx, id: string, versi: number, userId: string) {
  await lockDraftRequests(tx, id);
  // First write: it locks the draft, so of two postings, or a posting and a change, the second matches no row.
  const { count } = await tx.stockOpnameDraft.updateMany({
    where: { id, version: versi, status: 'Draft' }, data: { status: 'Posted', version: { increment: 1 }, updatedById: userId, lastError: null },
  });
  if (count === 0) return refuseVersion(tx, id, versi);
  const draft = await tx.stockOpnameDraft.findUniqueOrThrow({ where: { id }, include: DRAFT_TO_POST });
  const opname = (await withCount(draft, (body) => submitOpnameInTx(tx, body, userId)))!;
  await tx.stockOpnameDraft.update({ where: { id }, data: { postedOpnameId: opname.id } });
  await closeDraftRequests(tx, id, { userId, note: `Draft ini sudah diposting sebagai stok opname ${opname.opnameNumber}.` });
  return { ...opname, draft: { id, draftNumber: draft.draftNumber, status: draft.status, versi: draft.version } };
}

/** Keeps on the open draft why its posting was refused; the refusal itself rolled everything back. */
export async function notePostingRefused(db: Tx, id: string, versi: number, reason: string): Promise<void> {
  await db.stockOpnameDraft.updateMany({ where: { id, version: versi, status: 'Draft' }, data: { lastError: reason } });
}

/**
 * The counts of the sent lines still hold although the system stock moved: they are compared with the
 * new stock from now on, and stay the counts of who made them. Only against the stock the sender was
 * shown; if it moved again they are asked again.
 */
export async function recheckOpnameDraft(tx: Tx, id: string, { versi, items }: z.infer<typeof RecheckOpnameDraftSchema>, userId: string, now = new Date()) {
  const { count } = await tx.stockOpnameDraft.updateMany({
    where: { id, version: versi, status: 'Draft' }, data: { version: { increment: 1 }, updatedById: userId, lastError: null },
  });
  if (count === 0) return refuseVersion(tx, id, versi);
  const itemIds = items.map((i) => i.itemId);
  const draft = await tx.stockOpnameDraft.findUniqueOrThrow({ where: { id }, include: { items: { where: { itemId: { in: itemIds } }, include: { item: { select: { name: true } } } } } });
  const lines = new Map(draft.items.map((l) => [l.itemId, l]));
  const missing = itemIds.find((itemId) => !lines.has(itemId));
  if (missing) throw new BusinessError(`Item dengan ID ${missing} tidak ada di draft opname ini.`);
  const stock = await qtyAsOf(tx, { warehouseId: draft.warehouseId, itemIds, day: businessDayOf(draft.date) });
  const moved = items.filter((i) => opnameStockChanged(stock.get(i.itemId)!, i.systemStock)).map((i) => ({
    itemId: i.itemId, itemName: lines.get(i.itemId)!.item.name, actualStock: lines.get(i.itemId)!.actualStock.toString(),
    expectedSystemStock: new Decimal(i.systemStock).toString(), systemStock: stock.get(i.itemId)!.toString(),
  }));
  if (moved.length > 0) {
    throw recheckRequired(`Stok sistem ${moved.length} item bukan lagi angka yang Anda kirim (${changedLines(moved)}). Pastikan lagi hitungan barisnya terhadap stok yang baru.`, moved);
  }
  const confirmed = draft.items.filter((l) => opnameStockChanged(stock.get(l.itemId)!, l.expectedSystemStock.toString()))
    .map(({ itemId, actualStock, notes, changedById }) => ({ itemId, actualStock, notes, changedById, expectedSystemStock: stock.get(itemId)!.toDecimalPlaces(3).toNumber(), recheckedAt: now }));
  const counts = await replaceLines(tx, { draftId: id, draftNumber: draft.draftNumber, versi, userId }, confirmed.map((l) => l.itemId), confirmed);
  if (confirmed.length > 0) await tx.stockOpnameDraftChange.create({ data: { draftId: id, version: versi, changedById: userId, ...counts } });
  return changedLinesView(tx, id, itemIds);
}
