/** The one way a stock count is checked and posted (E3-R11): POST /stock-opname and the posting of a count draft run submitOpnameInTx. */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { BusinessError } from '../../utils/errors';
import { businessDayRange } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { getOpenFiscalYear } from '../../utils/fiscalYear';
import type { JournalLineInput } from '../../utils/journalLineRules';
import type { CreateStockOpnameSchema } from '../../utils/schemas';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { postJournal } from '../ledger/postJournal';
import { OPNAME_REFERENCE_TYPE } from '../stockOpnameList';
import { postInbound, postOutbound } from './inventoryLedger';
import { VALUE_DP } from './inventoryValueMath';
import { inventoryAccountFor } from './itemAccount';
import { qtyAsOf } from './stockAsOf';
import { assertStockAvailable, lockInventoryRows, type LockedItem } from './stockLocks';
import { assertVarianceAccountUsable } from './varianceAccount';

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

interface OpnameLine { itemId: string; difference: Decimal; totalValue: Decimal }

interface OpnameEffectsInput {
  opnameId: string;
  opnameNumber: string;
  date: Date;
  fiscalYearId: string;
  userId: string;
  warehouseId: string;
  items: Map<string, LockedItem>;
  lines: OpnameLine[];
}

/** DR `debitId` / CR `creditId` of a positive amount, or the other way round of a negative one. */
function pair(debitId: string, creditId: string, amount: Decimal, description: string): JournalLineInput[] {
  if (amount.isZero()) return [];
  const [dr, cr] = amount.gt(0) ? [debitId, creditId] : [creditId, debitId];
  const value = amount.abs().toString();
  return [
    { accountId: dr, debit: value, credit: 0, description },
    { accountId: cr, debit: 0, credit: value, description },
  ];
}

async function itemInventoryAccount(tx: Tx, item: LockedItem): Promise<string> {
  const accountId = await inventoryAccountFor(tx, item);
  if (!accountId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');
  return accountId;
}

/**
 * The count's stock and value through the value ledger (E3-R6), dated the count date, then its
 * journal JV-<opname> of the same amounts against Selisih Persediaan through postJournal
 * (assertVarianceAccountUsable: never the rounding account or a group):
 * - a surplus line: AdjustmentIn at |difference| x the average;
 * - a deficit line: AdjustmentOut valued by the ledger from the book.
 * Returns the posted movement of each line.
 */
async function postOpnameEffects(tx: Tx, i: OpnameEffectsInput) {
  const varianceAccount = await assertVarianceAccountUsable(tx);
  const journalLines: JournalLineInput[] = [];
  const posted: { itemId: string; movementId: string; unitCost: Decimal; value: Decimal }[] = [];
  const base = {
    date: i.date, fiscalYearId: i.fiscalYearId, createdById: i.userId, warehouseId: i.warehouseId,
    referenceType: OPNAME_REFERENCE_TYPE, referenceId: i.opnameId, referenceNumber: i.opnameNumber,
    offsetAccountId: varianceAccount.id,
  };

  for (const line of i.lines) {
    const item = i.items.get(line.itemId)!;
    const quantity = line.difference.abs();
    const notes = `Stok opname ${i.opnameNumber}: ${item.name}`;
    const movement = line.difference.gt(0)
      ? await postInbound(tx, { ...base, itemId: item.id, movementType: 'AdjustmentIn', quantity, value: line.totalValue, notes })
      : await postOutbound(tx, { ...base, itemId: item.id, movementType: 'AdjustmentOut', quantity, notes });
    posted.push({ itemId: item.id, movementId: movement.movement.id, unitCost: movement.unitCost, value: movement.valueDelta.abs() });
    const label = line.difference.gt(0) ? 'Surplus' : 'Defisit';
    journalLines.push(...pair(await itemInventoryAccount(tx, item), varianceAccount.id, movement.valueDelta, `${label} stok ${item.name}: ${i.opnameNumber}`));
  }

  if (journalLines.length > 0) {
    await postJournal(tx, {
      date: i.date,
      narration: `Penyesuaian stok opname: ${i.opnameNumber}`,
      lines: journalLines,
      sourceType: 'SYSTEM_DOC',
      createdBy: i.userId,
      // The cancel finds and voids the count's journal by this number (findDocumentJournals).
      entryNumber: `JV-${i.opnameNumber}`,
      accountRule: DOCUMENT_RULE,
      partyRule: 'off',
      expectFiscalYearId: i.fiscalYearId,
    });
  }
  return { lines: posted };
}

/** Checks and posts one stock count: the document, its movements and its journal. The caller owns the transaction. */
export async function submitOpnameInTx(tx: Tx, body: OpnameBody, userId: string) {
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
  const missing = itemIds.find((id) => !locked.items.has(id));
  if (missing) throw new BusinessError(`Item dengan ID ${missing} tidak ditemukan.`);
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

  const lines = body.items.map((input) => {
    const item = locked.items.get(input.itemId)!;
    const system = systemStock.get(input.itemId)!.toDecimalPlaces(3);
    const difference = new Decimal(input.actualStock).minus(system).toDecimalPlaces(3);
    return {
      itemId: input.itemId,
      system,
      actualStock: input.actualStock,
      difference,
      // A surplus comes in at the average; a deficit's cost and value are the ledger's (set below).
      unitCost: item.averageCost,
      totalValue: difference.abs().times(item.averageCost).toDecimalPlaces(VALUE_DP),
      notes: input.notes || null,
    };
  });
  const withDiff = lines.filter((l) => !l.difference.isZero());

  // A count dated in the past takes its deficit out of today's stock: the warehouse must still
  // hold it (the stock that left since was counted as there).
  await assertStockAvailable(
    tx,
    withDiff.filter((l) => l.difference.lt(0)).map((l) => ({ itemId: l.itemId, warehouseId, quantity: l.difference.abs() })),
    { context: 'stockOpname.create', userId },
  );

  // Numbers after the item locks (LOCK ORDER in services/inventory/stockLocks.ts).
  const opnameNumber = await generateDocumentNumber(tx, 'SO', txDate, fiscalYear.id);
  const so = await tx.stockOpname.create({
    data: {
      opnameNumber,
      date: txDate,
      status: 'Submitted',
      notes: body.notes || null,
      warehouseId,
      fiscalYearId: fiscalYear.id,
      createdById: userId,
      submittedAt: new Date(),
      items: {
        create: lines.map((l) => ({
          itemId: l.itemId, warehouseId, systemStock: l.system.toString(), actualStock: l.actualStock,
          difference: l.difference.toString(), unitCost: l.unitCost.toString(), totalValue: l.totalValue.toString(), notes: l.notes,
        })),
      },
    },
  });

  if (withDiff.length > 0) {
    const posted = await postOpnameEffects(tx, {
      opnameId: so.id, opnameNumber, date: txDate, fiscalYearId: fiscalYear.id, userId,
      warehouseId, items: locked.items, lines: withDiff,
    });
    // Link the movements and store each line's posted cost and value (a deficit is valued from the book).
    for (const line of posted.lines) {
      await tx.stockOpnameItem.updateMany({
        where: { stockOpnameId: so.id, itemId: line.itemId },
        data: { movementId: line.movementId, unitCost: line.unitCost.toString(), totalValue: line.value.toString() },
      });
    }
  }

  return tx.stockOpname.findUnique({
    where: { id: so.id },
    include: {
      createdBy: { select: { fullName: true } },
      warehouse: { select: { id: true, code: true, name: true } },
      items: {
        include: { item: { select: { id: true, name: true, code: true, unit: true } } },
        orderBy: { item: { code: 'asc' } },
      },
    },
  });
}
