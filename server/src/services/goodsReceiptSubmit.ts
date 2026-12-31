import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { checkPurchaseOrderReceivable } from './purchaseOrderLifecycle';
import { resolvePoItemLinks } from './purchaseOrderRules';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { lockInventoryRows, type LockedItem } from './inventory/stockLocks';
import { postInbound } from './inventory/inventoryLedger';
import { assertStockUnits, stockItems } from './inventory/stockUnit';
import { UNIT_COST_DP } from './inventory/inventoryValueMath';
import { poReceiptUnitCost, type PoReceiptLine } from './purchasing/poPricing';
import { loadPurchaseVatContext } from './purchasing/purchaseLineVat';
import { lockPurchaseOrder, lockPurchaseOrderLines } from './purchasing/purchaseOrderLocks';
import {
  assertReceiptLineMatchesPo, assertReceiptLineOnPo, overReceiptError, receiptOverages, writeReceiptPoAudit, type ReceiptPoLine,
} from './purchasing/receiptPoCheck';
import { assertNotConsigned } from './inventory/consignmentGuard';
import { assertConsignmentOwner, consignmentVariantsInTx } from './consignmentVariant';
import { inventoryAccountFor } from './inventory/itemMasterGuard';
import { updateAccountBalance } from '../utils/accountBalance';
import { systemAccounts } from './systemAccounts';
import type { VatRegime } from './vat/regime';
import { logger } from '../lib/logger';

type Tx = Prisma.TransactionClient;

/**
 * Error code (400): a company STT line into an item that holds customer-owned goods (owner decision #5),
 * which only STTs from before the consignment variants (rule 21) left there.
 */
export const GR_CUSTOMER_OWNED_OWN_STOCK = 'GR_CUSTOMER_OWNED_OWN_STOCK';

/**
 * Whether the item holds customer-owned goods: stock above 0 without value, and an active
 * customer-owned STT line of the item. The source is checked, not the zero value alone, so an item
 * that holds only zero-cost goods of its own (a by-product) still takes a receipt.
 */
async function holdsCustomerGoods(tx: Tx, item: LockedItem): Promise<boolean> {
  if (!item.currentStock.gt(0) || !item.stockValue.isZero()) return false;
  const line = await tx.goodsReceiptItem.findFirst({
    where: { inventoryItemId: item.id, goodsReceipt: { isCustomerOwned: true, status: 'Submitted' } },
    select: { id: true },
  });
  return line !== null;
}

/** The reverse of owner decision #5: own goods blended with zero-value customer goods would be costed at a diluted average. */
function ownIntoCustomerStock(itemName: string): BusinessError {
  return new BusinessError(
    `Barang milik perusahaan tidak dapat diterima ke item '${itemName}' karena item ini berisi barang titipan Customer. ` +
      'Gunakan item terpisah untuk barang titipan.',
    GR_CUSTOMER_OWNED_OWN_STOCK,
  );
}

export interface SubmitGoodsReceiptInput {
  date: string;
  partyId: string;
  purchaseOrderId?: string | null;
  /** Barang titipan: `partyId` is the Customer who owns it. Quantity only, into the Customer's variant of each item. */
  isCustomerOwned?: boolean;
  nomorMobil?: string | null;
  driverName?: string | null;
  recipientName?: string | null;
  notes?: string | null;
  items: Array<{
    inventoryItemId: string;
    warehouseId: string;
    itemName: string;
    quantity: number;
    unit: string;
    /** Optional — kalau 0/undefined, service pakai averageCost item saat ini
     * sebagai provisional cost. PI submit nanti yang fix harga aktual. */
    lockedUnitCost?: number;
    description?: string | null;
    purchaseOrderItemId?: string | null;
  }>;
}

export interface SubmitGoodsReceiptOptions {
  /**
   * Accept lines past the PO's ordered quantity (plus tolerance) with this reason, logged per PO line
   * in audit_trail. The route passes it only for approval.bypass holders with a reason of >= 10
   * characters (owner decision #6).
   */
  overReceipt?: { reason: string };
}

type ReceiptLine = SubmitGoodsReceiptInput['items'][number];

/**
 * The lines with their PO-line link resolved: a line without one gets the PO line of the same
 * inventory item (unique candidate only, resolvePoItemLinks). Returns new line objects; the input is
 * left as it is.
 */
export async function linkedToPoLines(tx: Tx, purchaseOrderId: string, items: readonly ReceiptLine[]): Promise<ReceiptLine[]> {
  const poItems = await tx.purchaseOrderItem.findMany({
    where: { purchaseOrderId },
    select: { id: true, inventoryItemId: true },
  });
  const resolved = resolvePoItemLinks([...items], poItems, (l) =>
    new BusinessError(
      `Item '${l.itemName}' muncul lebih dari satu kali di PO. Pilih baris PO secara eksplisit (muat ulang baris dari PO).`,
    ),
  );
  return items.map((l, i) => ({ ...l, purchaseOrderItemId: resolved[i] }));
}

/**
 * Unit cost of a line of the company's own goods and the value it posts (E5-R8), in order: price entered
 * on the STT line → net price of the linked PO line (after its discount, with the PPN that is not credited; only in the same unit
 * and for the same item or a PO line without one, poReceiptUnitCost) → the item's current average. 0 when
 * there is none. The PI later sets the actual price and posts the variance.
 */
export function provisionalCost(
  line: Pick<ReceiptLine, 'quantity' | 'unit' | 'lockedUnitCost'>, item: { id: string; averageCost: Decimal }, regime: VatRegime, poLine?: PoReceiptLine,
): { unitCost: Decimal; value: Decimal } {
  const provided = Number(line.lockedUnitCost ?? 0);
  const poCost = poLine ? poReceiptUnitCost(poLine, { unit: line.unit, inventoryItemId: item.id }, regime) : null;
  const cost = provided > 0 ? new Decimal(provided) : poCost ?? Decimal.max(item.averageCost, 0);
  const unitCost = cost.toDecimalPlaces(UNIT_COST_DP);
  return { unitCost, value: unitCost.times(line.quantity).toDecimalPlaces(2) };
}

async function receiptSupplier(tx: Tx, partyId: string): Promise<{ id: string; name: string }> {
  const party = await tx.party.findUnique({ where: { id: partyId } });
  if (!party) throw new BusinessError('Supplier tidak ditemukan.');
  if (!party.isActive) throw new BusinessError(`Supplier '${party.name}' tidak aktif.`);
  if (party.partyType !== 'Supplier' && party.partyType !== 'Both') {
    throw new BusinessError(`Party '${party.name}' bukan supplier.`);
  }
  return party;
}

/** The lines of a consigned STT on the Customer's variant of each item, named after it. */
async function consignedLines(tx: Tx, ownerId: string, lines: readonly ReceiptLine[]): Promise<ReceiptLine[]> {
  const variants = await consignmentVariantsInTx(tx, { itemIds: lines.map((l) => l.inventoryItemId), ownerId });
  return lines.map((l) => {
    const variant = variants.get(l.inventoryItemId)!;
    return { ...l, inventoryItemId: variant.id, itemName: variant.name };
  });
}

/**
 * Submit an STT/BPB: each line posts an In through the value ledger (postInbound) at its line value,
 * linked PO lines get qtyReceived. One JE per STT: DR Persediaan (per inventoryAccountFor) / CR Hutang
 * Belum Tagih (accrual), of the same line values, so book = GL. A customer-owned line comes in at
 * value 0 on the Customer's variant of its item (rule 21), so it never touches the average of own goods.
 * Against a PO (E5-R9, receiptPoCheck.ts): the PO header and lines are locked first; every line must
 * resolve to a PO line (an item outside the PO goes on a separate STT without PO), be for its PO line's
 * item (or a PO line without one) and in its unit, and no PO line may go past its
 * ordered quantity plus tolerance unless `opts.overReceipt` gives a reason.
 * Caller owns the transaction.
 */
export async function submitGoodsReceiptInTx(
  tx: Tx,
  body: SubmitGoodsReceiptInput,
  userId: string,
  opts: SubmitGoodsReceiptOptions = {},
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');

  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);

  const isCustomerOwned = body.isCustomerOwned === true;
  const party = isCustomerOwned ? await assertConsignmentOwner(tx, body.partyId) : await receiptSupplier(tx, body.partyId);
  if (isCustomerOwned && body.purchaseOrderId) {
    throw new BusinessError('STT barang titipan tidak boleh terkait Purchase Order.');
  }

  // PO header first (lock order §1d): its status is read after the lock, so a PO cancelled or closed
  // concurrently is seen, and two receipts of one PO count its lines one after the other.
  let poNumber: string | null = null;
  if (body.purchaseOrderId) {
    await lockPurchaseOrder(tx, body.purchaseOrderId);
    const po = await tx.purchaseOrder.findUnique({ where: { id: body.purchaseOrderId } });
    if (!po) throw new BusinessError('Purchase Order tidak ditemukan.');
    // Only ordered (Submitted), non-closed POs — Draft / pending approval excluded.
    const receivable = checkPurchaseOrderReceivable(po);
    if (!receivable.ok) throw new BusinessError(receivable.error);
    // PO Khusus: kalau partyId di-set, supplier harus match
    if (po.partyId && po.partyId !== body.partyId) {
      throw new BusinessError(
        'Supplier STT berbeda dengan supplier yang ditetapkan di PO. PO ini khusus untuk supplier lain.',
      );
    }
    poNumber = po.poNumber;
  }

  // PO set but a line has no PO-line link → auto-match by inventory item (unique candidate only).
  // Without this the header links to the PO yet qtyReceived never moves (silent); a line still
  // without one is refused below (assertReceiptLineOnPo).
  const sentLines = body.purchaseOrderId
    ? await linkedToPoLines(tx, body.purchaseOrderId, body.items)
    : body.items;

  // Each PO-line link must belong to the PO this STT points at; otherwise the
  // receipt would bump qtyReceived on a different PO.
  // The linked PO lines are locked (id order) and loaded once: ownership, item / unit / quantity
  // against the PO (E5-R9) and the provisional cost below.
  const linkedPoItemIds = [...new Set(sentLines.map((l) => l.purchaseOrderItemId).filter((v): v is string => !!v))];
  const poLines = new Map<string, PoReceiptLine & ReceiptPoLine>();
  if (linkedPoItemIds.length > 0) {
    if (!body.purchaseOrderId) {
      throw new BusinessError('Baris STT terhubung ke baris PO, tetapi PO tidak dipilih.');
    }
    await lockPurchaseOrderLines(tx, linkedPoItemIds);
    const owned = await tx.purchaseOrderItem.findMany({
      where: { id: { in: linkedPoItemIds }, purchaseOrderId: body.purchaseOrderId },
      select: {
        id: true, itemName: true, estimatedRate: true, discount: true, unit: true, inventoryItemId: true, quantity: true, qtyReceived: true,
        taxPct: true, vatTreatment: true, vatSharePct: true,
      },
    });
    if (owned.length !== linkedPoItemIds.length) {
      throw new BusinessError('Ada baris STT yang terhubung ke baris PO lain. Pilih ulang PO agar baris dimuat dari PO tersebut.');
    }
    for (const { id, ...poLine } of owned) poLines.set(id, poLine);
  }
  if (!isCustomerOwned) await assertNotConsigned(tx, sentLines.map((l) => l.inventoryItemId), 'STT barang milik sendiri');
  const { regime } = await loadPurchaseVatContext(tx, parsedDate);
  const stock = await stockItems(tx, sentLines);
  for (const line of sentLines) {
    if (poNumber) assertReceiptLineOnPo(line, poNumber);
    const poLine = line.purchaseOrderItemId ? poLines.get(line.purchaseOrderItemId) : undefined;
    if (poLine) {
      assertReceiptLineMatchesPo(line, poLine, { poNumber: poNumber ?? '', stockUnit: stock.get(line.inventoryItemId)?.unit });
    }
  }
  await assertStockUnits(tx, sentLines);
  const overages = receiptOverages(sentLines, poLines);
  const overReceiptReason = opts.overReceipt?.reason.trim() || null;
  if (overages.length > 0 && !overReceiptReason) throw overReceiptError(overages[0], poNumber ?? '');

  const accruedAcct = await systemAccounts.getAccount('ACCRUED_PAYABLE');

  const sttNumber = await generateDocumentNumber(tx, 'STT', parsedDate, fiscalYear.id);
  const lines = isCustomerOwned ? await consignedLines(tx, party.id, sentLines) : sentLines;

  const goodsReceipt = await tx.goodsReceipt.create({
    data: {
      sttNumber,
      date: parsedDate,
      partyId: body.partyId,
      purchaseOrderId: body.purchaseOrderId ?? null,
      isCustomerOwned,
      status: 'Submitted',
      notes: body.notes ?? null,
      nomorMobil: body.nomorMobil ?? null,
      driverName: body.driverName ?? null,
      recipientName: body.recipientName ?? null,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
    },
  });

  if (poNumber) {
    await writeReceiptPoAudit(tx, {
      userId, goodsReceiptId: goodsReceipt.id, sttNumber, poNumber, overages, reason: overReceiptReason,
      withoutItem: lines.flatMap((l) =>
        l.purchaseOrderItemId && !poLines.get(l.purchaseOrderItemId)?.inventoryItemId
          ? [{ purchaseOrderItemId: l.purchaseOrderItemId, inventoryItemId: l.inventoryItemId, itemName: l.itemName }]
          : [],
      ),
    });
  }

  // Lock every line's item (and its row at the line warehouse) once, before the first SM number:
  // the reads inside the loop then see the stock and average no concurrent posting can change.
  await lockInventoryRows(tx, {
    itemIds: lines.map((l) => l.inventoryItemId),
    pairs: lines.map((l) => ({ itemId: l.inventoryItemId, warehouseId: l.warehouseId })),
  });

  const drByAccount = new Map<string, { amount: Decimal; names: string[] }>();
  let totalCr = new Decimal(0);

  for (const line of lines) {
    // Read again per line: a line repeating an item sees the book after the earlier line.
    const invItem = (await lockInventoryRows(tx, { itemIds: [line.inventoryItemId] })).items.get(line.inventoryItemId);
    if (!invItem) throw new BusinessError(`Item '${line.itemName}' tidak ditemukan.`);
    if (!invItem.isActive) throw new BusinessError(`Item '${invItem.name}' tidak aktif.`);
    if (!isCustomerOwned && (await holdsCustomerGoods(tx, invItem))) throw ownIntoCustomerStock(invItem.name);

    const wh = await tx.warehouse.findUnique({ where: { id: line.warehouseId } });
    if (!wh) throw new BusinessError(`Gudang tidak ditemukan untuk '${line.itemName}'.`);

    const qty = new Decimal(line.quantity);
    const poLine = line.purchaseOrderItemId ? poLines.get(line.purchaseOrderItemId) : undefined;
    // Customer-owned goods are valued at 0 (not our asset), so the JE is skipped (totalCr = 0).
    const { unitCost, value: totalValue } = isCustomerOwned
      ? { unitCost: new Decimal(0), value: new Decimal(0) }
      : provisionalCost(line, invItem, regime, poLine);

    // Own goods must not come in at cost 0: it dilutes WAC to 0 and later Outs drive the
    // inventory GL balance negative. Customer-owned goods are exempt.
    if (!isCustomerOwned && unitCost.lte(0)) {
      throw new BusinessError(
        `Harga satuan untuk '${invItem.name}' belum ada (item baru, belum pernah ada stok masuk). ` +
          `Isi Harga perkiraan di baris STT, atau tandai STT ini sebagai Barang Titipan Customer ` +
          `bila barang bukan milik perusahaan.`,
      );
    }

    // totalValue is the line's debit to inventory; the ledger books the same amount (book = GL).
    const acctId = await inventoryAccountFor(tx, invItem);
    if (!acctId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');

    const { movement } = await postInbound(tx, {
      movementType: 'In',
      itemId: invItem.id,
      warehouseId: wh.id,
      quantity: qty,
      value: totalValue,
      date: parsedDate,
      fiscalYearId: fiscalYear.id,
      createdById: userId,
      referenceType: 'GoodsReceipt',
      referenceId: goodsReceipt.id,
      referenceNumber: sttNumber,
      // The STT journal credits Hutang Belum Tagih for every valued line.
      offsetAccountId: accruedAcct.id,
      notes: `Penerimaan barang dari ${party.name} (${sttNumber})`,
    });

    // Create GR item row with SM link
    const grItem = await tx.goodsReceiptItem.create({
      data: {
        goodsReceiptId: goodsReceipt.id,
        inventoryItemId: invItem.id,
        warehouseId: wh.id,
        itemName: line.itemName,
        quantity: qty.toNumber(),
        unit: line.unit,
        lockedUnitCost: unitCost.toString(),
        description: line.description ?? null,
        purchaseOrderItemId: line.purchaseOrderItemId ?? null,
        stockMovementId: movement.id,
      },
    });

    if (line.purchaseOrderItemId) {
      await tx.purchaseOrderItem.update({
        where: { id: line.purchaseOrderItemId },
        data: { qtyReceived: { increment: qty.toNumber() } },
      });
    }

    const existing = drByAccount.get(acctId);
    if (existing) {
      existing.amount = existing.amount.plus(totalValue);
      existing.names.push(line.itemName);
    } else {
      drByAccount.set(acctId, { amount: totalValue, names: [line.itemName] });
    }
    totalCr = totalCr.plus(totalValue);

    logger.info(
      { sttId: goodsReceipt.id, grItemId: grItem.id, smId: movement.id, qty: qty.toNumber(), cost: unitCost.toNumber() },
      'Goods receipt line posted (stock In)',
    );
  }

  // Post single JE for STT: DR Persediaan / CR Hutang Belum Tagih
  if (totalCr.gt(0)) {
    const jvNumber = `JV-${sttNumber}`;
    const items: { accountId: string; partyId: string | null; debit: number; credit: number; description: string }[] = [];

    for (const [acctId, data] of drByAccount) {
      items.push({
        accountId: acctId,
        partyId: null,
        debit: data.amount.toNumber(),
        credit: 0,
        description: `Penerimaan barang (${data.names.join(', ')}): ${sttNumber}`,
      });
    }
    items.push({
      accountId: accruedAcct.id,
      partyId: body.partyId,
      debit: 0,
      credit: totalCr.toNumber(),
      description: `Accrual hutang belum tagih: ${sttNumber} - ${party.name}`,
    });

    const journalEntry = await tx.journalEntry.create({
      data: {
        entryNumber: jvNumber,
        date: parsedDate,
        narration: `Penerimaan barang ${sttNumber} - ${party.name}`,
        status: 'Submitted',
        fiscalYearId: fiscalYear.id,
        createdBy: userId,
        submittedAt: new Date(),
        items: { create: items },
      },
    });

    await tx.accountingLedgerEntry.createMany({
      data: items.map((it) => ({
        date: parsedDate,
        accountId: it.accountId,
        partyId: it.partyId,
        debit: it.debit,
        credit: it.credit,
        referenceType: 'JournalEntry',
        referenceId: journalEntry.id,
        description: it.description,
        fiscalYearId: fiscalYear.id,
      })),
    });

    for (const it of items) {
      await updateAccountBalance(tx, it.accountId, it.debit, it.credit);
    }
  }

  logger.info(
    { sttId: goodsReceipt.id, sttNumber, partyId: body.partyId, totalValue: totalCr.toNumber(), lines: lines.length },
    'Goods receipt submitted',
  );

  return goodsReceipt;
}
