import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber, lockDocumentSeries } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { resolveWarehouseId } from '../utils/warehouseStock';
import { logger } from '../lib/logger';
import { assertStockAvailable, lockInventoryRows, STOCK_INSUFFICIENT } from './inventory/stockLocks';
import { postOutbound } from './inventory/inventoryLedger';
import { assertStockUnits } from './inventory/stockUnit';
import { linkTemporaryNotesToDoInTx } from './temporaryDeliveryNote';
import { resolveSoLinksInTx } from './salesOrderDelivery';
import { ensureNoteCostInTx, isBillableNote, lockNoteAccounts, noteCostRoleAccount, type NoteType } from './deliveryCost';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { assertNoteTypeRules, hasTypedPrice, type TypedPrice } from './deliveryOrderRules';
import { setNotePricesInTx } from './deliveryPrices';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import { businessDay } from '../utils/periodGuard';

type Tx = Prisma.TransactionClient;

const formatQty = (d: Decimal) => d.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 3 });

export interface SubmitDeliveryOrderInput {
  /** Left out = SALES. */
  noteType?: NoteType;
  date: string;
  partyId: string;
  nomorMobil?: string | null;
  driverName?: string | null;
  recipientName?: string | null;
  notes?: string | null;
  items: Array<TypedPrice & {
    inventoryItemId?: string | null;
    warehouseId?: string | null;
    itemName: string;
    quantity: number;
    unit: string;
    description?: string | null;
    /** Sales Order line the line delivers; only an edit of a note made from a Sales Order takes it (E4-R14). */
    salesOrderItemId?: string | null;
  }>;
  allowNegativeStock?: boolean;
  negativeStockReason?: string | null;
  temporaryNoteIds?: string[];
}

/**
 * Submit a delivery order. Each inventory line is an Out of the value ledger (postOutbound), valued
 * from the book at delivery time; the note posts exactly that value in one cost journal, to the account
 * of its type (services/deliveryCost.ts). Negative stock is for sales notes only: approving a request
 * passes `allowNegativeStock` for every note. Caller owns the transaction.
 */
export async function submitDeliveryOrderInTx(
  tx: Tx,
  body: SubmitDeliveryOrderInput,
  userId: string,
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');

  const noteType = body.noteType ?? 'SALES';
  const billable = isBillableNote(noteType);
  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);
  const costAccount = await noteCostRoleAccount(tx, noteType);
  await assertNoteTypeRules(tx, noteType, body);
  // A new note has no Sales Order (generate-do links its lines itself): a line link is refused.
  await resolveSoLinksInTx(tx, null, body.items);
  await assertStockUnits(tx, body.items);

  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Customer tidak ditemukan.');
  if (!party.isActive) throw new BusinessError(`Customer '${party.name}' tidak aktif.`);
  if (party.partyType !== 'Customer' && party.partyType !== 'Both') {
    throw new BusinessError(`Party '${party.name}' bukan customer.`);
  }

  const doNumber = await generateDocumentNumber(tx, 'DO', parsedDate, fiscalYear.id);

  // Resolve each inventory line's warehouse once (the default one when the line has none), lock
  // the items and their rows at those warehouses, then check the lines summed per (item,
  // warehouse) against the locked stock: a concurrent outbound of the same stock waits for this
  // note instead of passing the same check.
  const lineWarehouse = new Map<number, string>();
  for (const [i, it] of body.items.entries()) {
    if (!it.inventoryItemId) continue;
    const whId = await resolveWarehouseId(tx, it.warehouseId);
    if (!whId) throw new BusinessError(`Item '${it.itemName}' perlu pilih gudang sumber.`);
    lineWarehouse.set(i, whId);
  }
  const stockLines = body.items.flatMap((it, i) =>
    it.inventoryItemId ? [{ itemId: it.inventoryItemId, warehouseId: lineWarehouse.get(i)!, quantity: it.quantity }] : []);
  const locked = await lockInventoryRows(tx, {
    itemIds: stockLines.map((l) => l.itemId),
    pairs: stockLines.map((l) => ({ itemId: l.itemId, warehouseId: l.warehouseId })),
  });
  for (const l of stockLines) {
    const inv = locked.items.get(l.itemId);
    if (!inv) throw new BusinessError('Item tidak ditemukan.');
    if (!inv.isActive) throw new BusinessError(`Item '${inv.name}' tidak aktif.`);
  }
  await assertStockAvailable(tx, stockLines, {
    context: 'deliveryOrder.submit',
    userId,
    allowNegative: billable && body.allowNegativeStock,
    reason: body.negativeStockReason,
    error: (s) => new BusinessError(
      `Stok '${s.itemName}' di gudang ${s.warehouseName} tidak cukup. Tersedia: ${formatQty(s.available)} ${s.unit}, dibutuhkan: ${formatQty(s.needed)} ${s.unit}. Buat produksi/transfer/penerimaan dulu.`,
      STOCK_INSUFFICIENT,
    ),
  });

  const deliveryOrder = await tx.deliveryOrder.create({
    data: {
      doNumber,
      date: parsedDate,
      partyId: body.partyId,
      status: 'Submitted',
      notes: body.notes || null,
      nomorMobil: body.nomorMobil || null,
      driverName: body.driverName || null,
      recipientName: body.recipientName || null,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      noteType,
      billingStatus: billable ? 'Unbilled' : 'NotBillable',
    },
  });

  // Before the first movement, whose offset account share-locks the row (services/ledger/postingLocks.ts).
  if (stockLines.length > 0) {
    await lockDocumentSeries(tx, 'SM', parsedDate);
    await lockNoteAccounts(tx, [], { repost: { type: noteType, itemIds: stockLines.map((l) => l.itemId) } });
  }

  // Per line: an Out through the ledger, then the DO item row linked to it.
  const lineIds: string[] = [];
  for (const [i, it] of body.items.entries()) {
    const warehouseId = lineWarehouse.get(i) ?? it.warehouseId ?? null;
    const movement = it.inventoryItemId
      ? (await postOutbound(tx, {
        movementType: 'Out',
        itemId: it.inventoryItemId,
        warehouseId: lineWarehouse.get(i)!,
        quantity: it.quantity,
        date: parsedDate,
        fiscalYearId: fiscalYear.id,
        createdById: userId,
        notes: `Auto dari ${doNumber}`,
        referenceType: 'DeliveryOrder',
        referenceId: deliveryOrder.id,
        referenceNumber: doNumber,
        offsetAccountId: costAccount.id,
      })).movement
      : null;
    const line = await tx.deliveryOrderItem.create({
      data: {
        deliveryOrderId: deliveryOrder.id,
        inventoryItemId: it.inventoryItemId ?? null,
        warehouseId,
        itemName: it.itemName,
        quantity: it.quantity,
        unit: it.unit,
        description: it.description || null,
        stockMovementId: movement?.id ?? null,
      },
      select: { id: true },
    });
    lineIds.push(line.id);
  }

  // Tautkan Surat Jalan Sementara (Open, pelanggan sama) ke DO ini — satu transaksi dengan pembuatan DO.
  if (body.temporaryNoteIds && body.temporaryNoteIds.length > 0) {
    await linkTemporaryNotesToDoInTx(tx, deliveryOrder.id, body.partyId, body.temporaryNoteIds);
  }

  await setNotePricesInTx(tx, deliveryOrder.id, body.items.flatMap((it, i) => (hasTypedPrice(it)
    ? [{ deliveryOrderItemId: lineIds[i], price: it.price ?? null, discountPct: it.priceDiscount, taxPct: it.priceTaxPct }] : [])), userId);
  await ensureNoteCostInTx(tx, deliveryOrder.id, { by: 'NOTE', actorId: userId });
  await syncDeliveryBillingInTx(tx, [deliveryOrder.id]);
  await refreshDeliveryAccrualInTx(tx, [deliveryOrder.id], { fromDay: businessDay(parsedDate), byPerson: true, actorId: userId });

  logger.info({ doNumber, noteType, items: body.items.length, partyId: body.partyId }, 'Delivery order submitted');

  return tx.deliveryOrder.findUniqueOrThrow({
    where: { id: deliveryOrder.id },
    include: { items: true, customer: true },
  });
}
