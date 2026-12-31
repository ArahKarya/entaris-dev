/** The one way a stock count is checked and posted (E3-R11): POST /stock-opname and the posting of a count draft run submitOpnameInTx. */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { BusinessError } from '../../utils/errors';
import { businessDayRange } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { getOpenFiscalYear } from '../../utils/fiscalYear';
import type { CreateStockOpnameSchema } from '../../utils/schemas';
import { splitCountDifference } from './countSplit';
import { VALUE_DP } from './inventoryValueMath';
import { postOpnameEffects, type EffectLine } from './opnameEffects';
import { assertCountedItems, OWNER_PARTY } from './opnameOwner';
import { countLimits, hasReason, OpnameReasonRequiredError, type CountLimit } from './opnameLimit';
import { qtyAsOf } from './stockAsOf';
import { assertStockAvailable, lockInventoryRows, type LockedItem } from './stockLocks';

type Tx = Prisma.TransactionClient;
type OpnameBody = z.infer<typeof CreateStockOpnameSchema>;

/**
 * Error code (409): the stock of a sent line as of the count date is no longer the stock the form
 * showed (expectedSystemStock): a movement was posted since the form loaded it. The answer lists the
 * lines; the user reloads the system stock and checks them again (E3-R11).
 */
export const OPNAME_STOCK_CHANGED = 'OPNAME_STOCK_CHANGED';

/**
 * Error code (409): a later active count of the same warehouse already counted one of the items, so
 * a count dated before it would book the same difference again (E3-R11). The user cancels the later
 * count first.
 */
export const OPNAME_LATER_COUNT_EXISTS = 'OPNAME_LATER_COUNT_EXISTS';

/** |expected − as of| above this is a changed stock (quantities are stored to 3 decimals). */
const OPNAME_VERSION_TOLERANCE = new Decimal('0.0005');

/** Whether the stock as of the count date is no longer the one shown when the line was counted. */
export const opnameStockChanged = (systemStock: Decimal, expected: Decimal.Value): boolean =>
  systemStock.minus(expected).abs().gt(OPNAME_VERSION_TOLERANCE);

export interface OpnameStockChange {
  itemId: string;
  itemName: string;
  expectedSystemStock: string;
  systemStock: string;
}

const NAMED_LINES = 5;
/** Each line with the stock it was counted against and the stock of now: whoever only reads the message (an approver, an agent) knows what to count again. */
export const changedLines = (items: readonly OpnameStockChange[]): string =>
  items.slice(0, NAMED_LINES).map((i) => `${i.itemName}: ${i.expectedSystemStock} menjadi ${i.systemStock}`).join(', ')
  + (items.length > NAMED_LINES ? `, dan ${items.length - NAMED_LINES} lainnya` : '');

/** OPNAME_STOCK_CHANGED with the changed lines, so the form can mark and refresh them. */
export class OpnameStockChangedError extends BusinessError {
  constructor(readonly items: OpnameStockChange[]) {
    super(
      `Stok sistem ${items.length} item berubah sejak form dibuka (${changedLines(items)}). Muat ulang stok sistem lalu periksa lagi barisnya.`,
      OPNAME_STOCK_CHANGED,
      409,
    );
    this.name = 'OpnameStockChangedError';
  }
}

/**
 * Refuses a count of an item a later active count of the same warehouse already counted: the stock
 * as of this date adds that count's own adjustment back, so this count would book the same
 * difference again and leave the later count's actual stock wrong. The user cancels the later count
 * first (409 OPNAME_LATER_COUNT_EXISTS). Runs after the item locks, so no later count commits in
 * between. "Later" is the as-of rule's next business day (stockAsOf.ts).
 */
async function assertNoLaterCount(
  tx: Prisma.TransactionClient,
  q: { warehouseId: string; itemIds: string[]; day: string },
): Promise<void> {
  const later = await tx.stockOpnameItem.findFirst({
    where: {
      itemId: { in: q.itemIds },
      OR: [{ warehouseId: q.warehouseId }, { warehouseId: null, stockOpname: { warehouseId: q.warehouseId } }],
      stockOpname: { status: 'Submitted', date: { gte: businessDayRange(q.day).lt } },
    },
    orderBy: { stockOpname: { date: 'desc' } },
    select: { item: { select: { name: true } }, stockOpname: { select: { opnameNumber: true } } },
  });
  if (!later) return;
  throw new BusinessError(
    `'${later.item.name}' sudah dihitung di stok opname ${later.stockOpname.opnameNumber} yang bertanggal sesudahnya. Batalkan stok opname itu dulu, lalu hitung ulang.`,
    OPNAME_LATER_COUNT_EXISTS,
    409,
  );
}

/** A checked line with what of its difference is normal; the value of a shortage is the ledger's in the end. */
export interface OpnameLine extends EffectLine {
  system: Decimal;
  actualStock: number;
  unitCost: Decimal;
  limit: CountLimit;
  notes: string | null;
  reason: string | null;
}

export interface CheckedOpname {
  txDate: Date;
  fiscalYearId: string;
  items: Map<string, LockedItem>;
  lines: OpnameLine[];
}

/** Lines above the normal limit say why, before anything is written; of consigned goods every difference does (rule 22). */
function assertReasons(lines: readonly OpnameLine[], items: Map<string, LockedItem>, consigned: boolean): void {
  const missing = lines.filter((l) => !(consigned ? l.difference : l.aboveQty).isZero() && !hasReason(l.reason));
  if (missing.length === 0) return;
  throw new OpnameReasonRequiredError(missing.map((l) => ({
    itemId: l.itemId, itemName: items.get(l.itemId)!.name, unit: items.get(l.itemId)!.unit, difference: l.difference.toString(),
    ratePct: l.limit.ratePct.toString(), limitQty: l.limit.limitQty.toString(), aboveQty: l.aboveQty.toString(),
  })), consigned);
}

/**
 * Every check of a stock count, without writing it: what a count that waits for approval passes before it
 * is queued, and again when it is posted. Holds the locks of the counted items.
 */
export async function checkOpnameInTx(tx: Tx, body: OpnameBody, userId: string): Promise<CheckedOpname> {
  // UTC midnight of the date: inside its business day (WIB), so movements and the journal fall on it.
  const txDate = new Date(body.date);
  const fiscalYear = await getOpenFiscalYear(tx, txDate);

  const existingDraft = await tx.stockOpname.findFirst({ where: { status: 'Draft' } });
  if (existingDraft) throw new BusinessError('Masih ada stok opname Draft yang belum selesai.');

  const warehouseId = body.warehouseId;
  const warehouse = await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { isActive: true } });
  if (!warehouse) throw new BusinessError('Gudang opname tidak ditemukan.');
  if (!warehouse.isActive) throw new BusinessError('Gudang tidak aktif.');

  // Lock every counted item (and its row at the warehouse) before reading the stock as of the
  // date, so no movement can commit between that read and the count's own posting. Only
  // existing rows are locked; the ledger creates one for a surplus.
  const itemIds = body.items.map((i) => i.itemId);
  const locked = await lockInventoryRows(tx, {
    itemIds,
    pairs: itemIds.map((itemId) => ({ itemId, warehouseId })),
    createMissing: false,
  });
  await assertCountedItems(tx, itemIds, body.ownerPartyId);
  await assertNoLaterCount(tx, { warehouseId, itemIds, day: body.date });

  const systemStock = await qtyAsOf(tx, { warehouseId, itemIds, day: body.date });
  const changed = body.items.filter((l) => opnameStockChanged(systemStock.get(l.itemId)!, l.expectedSystemStock));
  if (changed.length > 0) {
    throw new OpnameStockChangedError(changed.map((l) => ({
      itemId: l.itemId,
      itemName: locked.items.get(l.itemId)!.name,
      expectedSystemStock: new Decimal(l.expectedSystemStock).toString(),
      systemStock: systemStock.get(l.itemId)!.toString(),
    })));
  }

  const limits = await countLimits(tx, { warehouseId, day: body.date, systemStock });
  const lines = body.items.map((input): OpnameLine => {
    const item = locked.items.get(input.itemId)!;
    const system = systemStock.get(input.itemId)!.toDecimalPlaces(3);
    const difference = new Decimal(input.actualStock).minus(system).toDecimalPlaces(3);
    const totalValue = difference.abs().times(item.averageCost).toDecimalPlaces(VALUE_DP);
    const limit = limits.get(input.itemId)!;
    return {
      itemId: input.itemId,
      system,
      actualStock: input.actualStock,
      difference,
      // A surplus comes in at the average; a deficit's cost and value are the ledger's (set below).
      unitCost: item.averageCost,
      totalValue,
      limit,
      aboveQty: splitCountDifference({ difference, value: totalValue, limitQty: limit.limitQty }).aboveQty,
      notes: input.notes || null,
      reason: input.reason || null,
    };
  });
  assertReasons(lines, locked.items, !!body.ownerPartyId);

  // A count dated in the past takes its deficit out of today's stock: the warehouse must still
  // hold it (the stock that left since was counted as there).
  await assertStockAvailable(
    tx,
    lines.filter((l) => l.difference.lt(0)).map((l) => ({ itemId: l.itemId, warehouseId, quantity: l.difference.abs() })),
    { context: 'stockOpname.create', userId },
  );
  return { txDate, fiscalYearId: fiscalYear.id, items: locked.items, lines };
}

/** The split of a line as stored; a line without a difference has none. */
const splitColumns = ({ limit, aboveQty, difference }: OpnameLine) => (difference.isZero() ? {} : {
  normalRatePct: limit.ratePct.toString(), rateBasis: limit.basis, rateRunCount: limit.runCount, limitQty: limit.limitQty.toString(),
  normalQty: difference.minus(aboveQty).toString(), aboveQty: aboveQty.toString(),
});

/** Checks and posts one stock count: the document, its movements and its journal. The caller owns the transaction. */
export async function submitOpnameInTx(tx: Tx, body: OpnameBody, userId: string) {
  const { txDate, fiscalYearId, items, lines } = await checkOpnameInTx(tx, body, userId);
  const { warehouseId } = body;
  const withDiff = lines.filter((l) => !l.difference.isZero());

  // Numbers after the item locks (LOCK ORDER in services/inventory/stockLocks.ts).
  const opnameNumber = await generateDocumentNumber(tx, 'SO', txDate, fiscalYearId);
  const so = await tx.stockOpname.create({
    data: {
      opnameNumber,
      date: txDate,
      status: 'Submitted',
      notes: body.notes || null,
      warehouseId,
      ownerPartyId: body.ownerPartyId ?? null,
      fiscalYearId,
      createdById: userId,
      submittedAt: new Date(),
      items: {
        create: lines.map((l) => ({
          itemId: l.itemId, warehouseId, systemStock: l.system.toString(), actualStock: l.actualStock,
          difference: l.difference.toString(), unitCost: l.unitCost.toString(), totalValue: l.totalValue.toString(), notes: l.notes, reason: l.reason,
          ...splitColumns(l),
        })),
      },
    },
  });

  if (withDiff.length > 0) {
    const posted = await postOpnameEffects(tx, {
      opnameId: so.id, opnameNumber, date: txDate, fiscalYearId, userId,
      warehouseId, items, lines: withDiff,
    });
    // Link the movements and store each line's posted cost and value (a deficit is valued from the book).
    for (const line of posted) {
      await tx.stockOpnameItem.updateMany({
        where: { stockOpnameId: so.id, itemId: line.itemId },
        data: {
          movementId: line.movementId, unitCost: line.unitCost.toString(), totalValue: line.value.toString(),
          normalValue: line.normalValue.toString(), aboveValue: line.aboveValue.toString(),
        },
      });
    }
  }

  return tx.stockOpname.findUnique({
    where: { id: so.id },
    include: {
      createdBy: { select: { fullName: true } },
      warehouse: { select: { id: true, code: true, name: true } },
      ownerParty: OWNER_PARTY,
      items: {
        include: { item: { select: { id: true, name: true, code: true, unit: true } } },
        orderBy: { item: { code: 'asc' } },
      },
    },
  });
}
