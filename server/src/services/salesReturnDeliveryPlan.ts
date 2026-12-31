/**
 * A sales return of goods whose Surat Jalan is not billed yet (step 12, plan section 1.3 rule 2). It takes
 * back cost, never revenue or receivable:
 * - A line returns up to what is left of the note line: delivered less billed, returned and closed.
 * - A restocked line goes back at its share of the value the note took out of stock; the return that brings
 *   the line back in full takes the remaining cents.
 * - Goods given away carried their own PPN: its share comes back with every returned quantity, restocked or not.
 * Both are credited to the account the note's cost journal debited (services/deliveryCost.ts).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessDay } from '../utils/periodGuard';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { DO_COST_PENDING, isFreeGoodsNote, noteCostAccount, openCostDay, type NoteType } from './deliveryCost';
import { DELIVERY_BILLING_OLD_REST, openQuantity } from './deliveryOrderBilling';
import { deliveryDays } from './deliveryDays';
import { assertNotReleased } from './deliveryOrderRules';
import { UNIT_COST_DP } from './inventory/inventoryValueMath';
import { returnLineValue, type ReturnedFromDelivery } from './salesReturnLines';
import { deliveredFromWarehouse, returnedFromDelivery, SALES_RETURN_DUPLICATE_LINE, SALES_RETURN_WAREHOUSE_REQUIRED, type DeliveryReturnInput } from './salesReturnPlan';

type Tx = Prisma.TransactionClient;

/** Error code (400): more is returned than what is left of the note line. */
export const SALES_RETURN_EXCEEDS_OPEN = 'SALES_RETURN_EXCEEDS_OPEN';
/** Error code (400): the return is dated before the goods left. */
export const SALES_RETURN_BEFORE_DELIVERY = 'SALES_RETURN_BEFORE_DELIVERY';
/** Error code (400): the line has no active stock movement of the note, so there is nothing to put back. */
export const SALES_RETURN_NO_MOVEMENT = 'SALES_RETURN_NO_MOVEMENT';

export interface DeliveryReturnPlanLine {
  deliveryOrderItemId: string;
  inventoryItemId: string | null;
  /** The inventory item's own account (null: the INVENTORY role). */
  itemAccountId: string | null;
  /** The account the note's cost was debited to. */
  costAccountId: string;
  warehouseId: string | null;
  itemName: string;
  quantity: number;
  unit: string;
  restock: boolean;
  unitCostLoaded: number | null;
  /** Cost share of the returned quantity (2 dp); it goes back into stock only when `restock`. */
  value: Decimal;
  /** PPN of goods given away that comes back. */
  taxAmount: Decimal;
}

export interface DeliveryReturnPlan {
  date: Date;
  fiscalYearId: string;
  note: { id: string; doNumber: string; noteType: NoteType; partyId: string; customerName: string };
  /** The cost of an old note is posted together with the return. */
  costWaiting: boolean;
  lines: DeliveryReturnPlanLine[];
  /** Σ value of the restocked lines. */
  stockValue: Decimal;
  taxAmount: Decimal;
  /** Σ value of all lines and their PPN: what an approver decides on. */
  goodsValue: Decimal;
}

const ZERO = new Decimal(0);
const NONE: ReturnedFromDelivery = { quantity: ZERO, value: ZERO };
const dec = (v: { toString(): string } | null | undefined): Decimal => new Decimal(v?.toString() ?? 0);
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.plus(v), ZERO);

async function loadNote(tx: Tx, noteId: string) {
  const note = await tx.deliveryOrder.findUnique({
    where: { id: noteId },
    include: {
      customer: { select: { name: true } },
      items: { orderBy: { id: 'asc' }, include: { stockMovement: true, inventoryItem: { select: { accountId: true } } } },
    },
  });
  if (!note) throw new BusinessError('Surat Jalan tidak ditemukan.');
  if (note.status !== 'Submitted') throw new BusinessError(`Surat Jalan ${note.doNumber} sudah dibatalkan dan tidak bisa diretur.`);
  assertNotReleased(note);
  if (note.costPostedBy === 'INVOICE' && note.cogsJournalId === null && note.items.some((l) => openQuantity(l).gt(0))) {
    throw new BusinessError(
      `Sisa Surat Jalan ${note.doNumber} dari sebelum pembaruan belum diputuskan. Minta akuntan menyelesaikannya di Jurnal Peralihan dulu.`,
      DELIVERY_BILLING_OLD_REST,
    );
  }
  return note;
}

type LoadedNote = Awaited<ReturnType<typeof loadNote>>;
type LoadedLine = LoadedNote['items'][number];

/** Quantity and PPN that active returns before billing took of each note line. */
async function returnedVat(tx: Tx, noteLineIds: string[]): Promise<Map<string, ReturnedFromDelivery>> {
  const rows = await tx.salesReturnItem.groupBy({
    by: ['deliveryOrderItemId'],
    where: { deliveryOrderItemId: { in: noteLineIds }, salesReturn: { status: { not: 'Cancelled' } } },
    _sum: { quantity: true, taxAmount: true },
  });
  return new Map(rows.flatMap((r) => (r.deliveryOrderItemId === null ? []
    : [[r.deliveryOrderItemId, { quantity: dec(r._sum.quantity), value: dec(r._sum.taxAmount) }] as const])));
}

/** Cost share of the returned quantity; the note itself must have moved the goods out. */
function lineValue(note: LoadedNote, line: LoadedLine, quantity: number, prior: ReturnedFromDelivery): Decimal {
  if (!line.inventoryItemId) return ZERO;
  const out = line.stockMovement;
  if (!out || out.isCancelled || out.referenceType !== 'DeliveryOrder' || out.referenceId !== note.id) {
    throw new BusinessError(
      `Baris "${line.itemName}" di Surat Jalan ${note.doNumber} tidak punya mutasi stok keluar aktif dari Surat Jalan itu, jadi tidak bisa diretur.`,
      SALES_RETURN_NO_MOVEMENT,
    );
  }
  return returnLineValue(quantity, { quantity: out.quantity.toString(), value: dec(out.valueDelta).negated() }, prior);
}

function assertNoDuplicateLines(items: DeliveryReturnInput['items']): void {
  if (new Set(items.map((l) => l.deliveryOrderItemId)).size === items.length) return;
  throw new BusinessError('Satu baris Surat Jalan hanya boleh muncul sekali dalam satu retur.', SALES_RETURN_DUPLICATE_LINE);
}

interface Prior { stock: ReadonlyMap<string, ReturnedFromDelivery>; vat: ReadonlyMap<string, ReturnedFromDelivery> }

function planLine(note: LoadedNote, wanted: DeliveryReturnInput['items'][number], prior: Prior, costAccountId: string): DeliveryReturnPlanLine {
  const line = note.items.find((l) => l.id === wanted.deliveryOrderItemId);
  if (!line) throw new BusinessError(`Baris dari Surat Jalan tidak ditemukan (id=${wanted.deliveryOrderItemId}).`);
  const open = Decimal.max(openQuantity(line), 0);
  if (open.lt(wanted.quantity)) {
    throw new BusinessError(
      `Qty retur "${line.itemName}" (${wanted.quantity}) melebihi sisa Surat Jalan ${note.doNumber} yang belum ditagih (${open.toString()}).`,
      SALES_RETURN_EXCEEDS_OPEN,
    );
  }
  const restock = wanted.restock !== false && !!line.inventoryItemId;
  const warehouseId = wanted.warehouseId || deliveredFromWarehouse({ deliveryOrderItem: line, warehouseId: null });
  if (restock && !warehouseId) throw new BusinessError(`Gudang retur untuk '${line.itemName}' wajib dipilih.`, SALES_RETURN_WAREHOUSE_REQUIRED);
  const value = lineValue(note, line, wanted.quantity, prior.stock.get(line.id) ?? NONE);
  return {
    deliveryOrderItemId: line.id, inventoryItemId: line.inventoryItemId, itemAccountId: line.inventoryItem?.accountId ?? null, costAccountId,
    warehouseId, itemName: line.itemName, quantity: wanted.quantity, unit: line.unit, restock,
    unitCostLoaded: line.inventoryItemId ? value.div(wanted.quantity).toDecimalPlaces(UNIT_COST_DP).toNumber() : null,
    value,
    taxAmount: returnLineValue(wanted.quantity, { quantity: line.quantity.toString(), value: dec(line.vatAmount) }, prior.vat.get(line.id) ?? NONE),
  };
}

/** The cost of an old note is posted with the return, so its year must still take it. */
async function assertCostPostable(tx: Tx, note: LoadedNote, deliveryDay: string): Promise<void> {
  if (note.costPostedBy !== null || (await openCostDay(tx, deliveryDay)) !== null) return;
  throw new BusinessError(
    `HPP Surat Jalan ${note.doNumber} belum diposting dan tahun bukunya sudah tertutup atau terkunci. Jalankan Jurnal Peralihan dulu, lalu buat retur lagi.`,
    DO_COST_PENDING,
  );
}

/** Values and checks of the return without its writes. With `lock` (the submit) the note row is locked before it is read. */
export async function planDeliveryReturnInTx(tx: Tx, body: DeliveryReturnInput, opts: { lock: boolean }): Promise<DeliveryReturnPlan> {
  const date = new Date(body.date);
  if (isNaN(date.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  const fiscalYear = await getOpenFiscalYear(tx, date);
  if (opts.lock) await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ${body.deliveryOrderId} FOR UPDATE`;
  const note = await loadNote(tx, body.deliveryOrderId);
  assertNoDuplicateLines(body.items);

  const deliveryDay = (await deliveryDays(tx, [note.id])).get(note.id)!;
  if (businessDay(date) < deliveryDay) {
    throw new BusinessError(`Tanggal retur tidak boleh sebelum barang Surat Jalan ${note.doNumber} keluar (${deliveryDay}).`, SALES_RETURN_BEFORE_DELIVERY);
  }
  await assertCostPostable(tx, note, deliveryDay);

  const ids = note.items.map((l) => l.id);
  const [stock, vat, costAccountId] = await Promise.all([
    returnedFromDelivery(tx, ids.map((id) => ({ id, deliveryOrderItemId: id }))), returnedVat(tx, ids), noteCostAccount(tx, note.id, { unbilled: true }),
  ]);
  const lines = body.items.map((l) => planLine(note, l, { stock, vat }, costAccountId));
  const taxAmount = sum(lines.map((l) => l.taxAmount));
  return {
    date, fiscalYearId: fiscalYear.id,
    note: { id: note.id, doNumber: note.doNumber, noteType: note.noteType as NoteType, partyId: note.partyId, customerName: note.customer.name },
    costWaiting: note.costPostedBy === null,
    lines,
    stockValue: sum(lines.flatMap((l) => (l.restock ? [l.value] : []))),
    taxAmount,
    goodsValue: sum(lines.map((l) => l.value)).plus(taxAmount),
  };
}

/** The plan as the preview route answers it: money as 2-dp strings. */
export function deliveryReturnPreviewBody(plan: DeliveryReturnPlan) {
  return {
    deliveryOrder: plan.note,
    freeGoods: isFreeGoodsNote(plan.note.noteType),
    lines: plan.lines.map((l) => ({
      deliveryOrderItemId: l.deliveryOrderItemId, itemName: l.itemName, quantity: l.quantity, unit: l.unit,
      restock: l.restock, warehouseId: l.warehouseId, stockValue: (l.restock ? l.value : ZERO).toFixed(2), taxAmount: l.taxAmount.toFixed(2),
    })),
    stockValue: plan.stockValue.toFixed(2),
    taxAmount: plan.taxAmount.toFixed(2),
  };
}
