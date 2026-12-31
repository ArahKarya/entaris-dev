// Guards on the inventory item master (E2-R6, E3-R5). The account is an ASSET detail account inside
// the inventory subtree (the group the INVENTORY role account sits in); the Persediaan control
// account and other item accounts are allowed because they are exactly what stock is posted to.
// Once an item carries stock, or has a delivery order not yet invoiced, the master fields that
// stock and its value depend on are locked: the account, the unit, and switching the item off.

import { Prisma, type PrismaClient } from '@prisma/client';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { assertPostableAccount, TAX_ACCOUNT_ROLES, type PostableRule } from '../ledger/accountGuard';

type Tx = Prisma.TransactionClient;

export const ITEM_ACCOUNT_HAS_STOCK = 'ITEM_ACCOUNT_HAS_STOCK';
export const ITEM_ACCOUNT_NOT_INVENTORY = 'ITEM_ACCOUNT_NOT_INVENTORY';
export const ITEM_UNIT_IN_USE = 'ITEM_UNIT_IN_USE';
export const ITEM_HAS_STOCK = 'ITEM_HAS_STOCK';
/** DELETE of an item that has any stock movement, cancelled ones included (E7-R14). */
export const ITEM_HAS_MOVEMENTS = 'ITEM_HAS_MOVEMENTS';
/** DELETE of an item that Customers' consigned goods are based on. */
export const ITEM_HAS_CONSIGNED = 'ITEM_HAS_CONSIGNED';

export const ITEM_ACCOUNT_RULE: PostableRule = {
  label: 'Akun persediaan item',
  rootTypes: ['ASSET'],
  allowControl: ['INVENTORY', 'INVENTORY_ITEM'],
  alsoRestrict: TAX_ACCOUNT_ROLES,
  withinGroupOf: { role: 'INVENTORY', code: ITEM_ACCOUNT_NOT_INVENTORY },
};

/** The account stock posts to: the item's own, else the account mapped to the INVENTORY role. */
export async function inventoryAccountFor(tx: Tx, item: { accountId: string | null }): Promise<string | null> {
  if (item.accountId) return item.accountId;
  const mapped = await tx.systemAccountMapping.findFirst({
    where: { role: 'INVENTORY' },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { accountId: true },
  });
  return mapped?.accountId ?? null;
}

/** POST: the account must be a valid item account inside the inventory subtree; a new item has no stock. */
export async function assertItemAccountValid(tx: Tx, accountId: string | null | undefined): Promise<void> {
  if (!accountId) return;
  await assertPostableAccount(tx, accountId, ITEM_ACCOUNT_RULE);
}

/**
 * PUT: `newAccountId` is the requested `accountId` (null clears it). Does nothing when the stored
 * account is kept. Otherwise the new account must be valid and, when the account that stock posts
 * to actually changes, the item must hold no stock (quantity 0 in the item and every warehouse;
 * negative stock counts as stock). Call it in the transaction that holds the item row lock.
 */
export async function assertItemAccountChange(tx: Tx, itemId: string, newAccountId: string | null): Promise<void> {
  const item = await tx.inventoryItem.findUnique({ where: { id: itemId }, select: { accountId: true, currentStock: true } });
  if (!item || item.accountId === newAccountId) return;

  await assertItemAccountValid(tx, newAccountId);

  const [before, after] = await Promise.all([
    inventoryAccountFor(tx, item),
    inventoryAccountFor(tx, { accountId: newAccountId }),
  ]);
  if (before === after) return;

  if (await itemHoldsStock(tx, itemId, item.currentStock)) {
    throw new BusinessError(
      'Akun persediaan item tidak dapat diganti selama item masih memiliki stok (termasuk stok negatif). Kosongkan stok di semua gudang terlebih dahulu.',
      ITEM_ACCOUNT_HAS_STOCK,
    );
  }
  if ((await openDeliveryLines(tx, itemId)) > 0) {
    throw new BusinessError(
      'Akun persediaan item tidak dapat diganti selama item masih ada di Surat Jalan yang belum ditagih. Buat Invoice dari Surat Jalan itu atau batalkan dulu.',
      ITEM_ACCOUNT_HAS_STOCK,
    );
  }
  const reversible = await reversibleNote(tx, itemId);
  if (reversible) {
    throw new BusinessError(
      `Akun persediaan item tidak dapat diganti selama Surat Jalan ${reversible} masih bisa diubah atau dibatalkan: nilainya kembali ke akun lama. Ganti setelah bulannya dikunci, atau buat item baru.`,
      ITEM_ACCOUNT_HAS_STOCK,
    );
  }
}

/**
 * Number of a Surat Jalan naming the item whose cost journal can still be voided by an edit or a cancel, which
 * would put the value back on the account the journal credited: nothing of it billed, returned or closed, and
 * its date open. Goods given away stay so until their month is locked.
 */
async function reversibleNote(tx: Tx, itemId: string): Promise<string | null> {
  const lockDate = (await tx.periodLock.findFirst({ select: { lockDate: true } }))?.lockDate;
  const openFrom = lockDate ? startOfBusinessDay(addDays(lockDate.toISOString().slice(0, 10), 1)) : null;
  const note = await tx.deliveryOrder.findFirst({
    where: {
      status: 'Submitted', cogsJournalId: { not: null }, invoiceId: null, fiscalYear: { isClosed: false },
      ...(openFrom && { date: { gte: openFrom } }),
      items: { some: { inventoryItemId: itemId }, none: { OR: [{ qtyInvoiced: { gt: 0 } }, { qtyReturnedUnbilled: { gt: 0 } }, { qtyClosed: { gt: 0 } }] } },
    },
    orderBy: [{ date: 'desc' }, { doNumber: 'desc' }], select: { doNumber: true },
  });
  return note?.doNumber ?? null;
}

/** Stock on hand, negative included, in the item total or in any warehouse. */
export async function itemHoldsStock(tx: Tx, itemId: string, itemTotal: Prisma.Decimal): Promise<boolean> {
  if (!itemTotal.isZero()) return true;
  return (await tx.inventoryStock.count({ where: { itemId, currentStock: { not: 0 } } })) > 0;
}

/** Lines of submitted Surat Jalan naming the item with a rest to bill, or whose cost is not posted yet. */
async function openDeliveryLines(db: Tx | PrismaClient, itemId: string): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM delivery_order_items l JOIN delivery_orders dn ON dn.id = l.delivery_order_id
     WHERE l.inventory_item_id = ${itemId} AND dn.status = 'Submitted'
       AND (dn.cost_posted_by IS NULL
            OR (dn.billing_status <> 'NotBillable' AND l.quantity > l.qty_invoiced + l.qty_returned_unbilled + l.qty_closed))`;
  return row?.n ?? 0;
}

export interface ItemMasterPatch {
  unit?: string;
  isActive?: boolean;
  /** The requested accountId; null clears it, undefined leaves it. */
  accountId?: string | null;
}

/**
 * PUT: one entry point for the master fields stock depends on. Call it in the transaction that holds
 * the item row lock. Unit: refused while the item has an active movement or any stock, or is the base or the variant of consigned goods. Deactivating: refused while the item has stock or an uninvoiced delivery order. Account: see
 * assertItemAccountChange. Anything else on the item (name, category, minimum stock) is free.
 */
export async function assertItemChangeAllowed(tx: Tx, itemId: string, patch: ItemMasterPatch): Promise<void> {
  const item = await tx.inventoryItem.findUnique({
    where: { id: itemId },
    select: { unit: true, isActive: true, currentStock: true },
  });
  if (!item) return;

  if (patch.unit !== undefined && patch.unit !== item.unit) {
    // Consigned goods move in the unit of their base item, so neither side changes alone.
    if ((await tx.inventoryItem.count({ where: { OR: [{ id: itemId, baseItemId: { not: null } }, { baseItemId: itemId }] } })) > 0) {
      throw new BusinessError(
        'Satuan item tidak dapat diganti karena item ini dipakai bersama barang titipan Customer. Buat item baru dengan satuan yang diinginkan.',
        ITEM_UNIT_IN_USE,
      );
    }
    const used = (await tx.stockMovement.count({ where: { itemId, isCancelled: false } })) > 0
      || (await itemHoldsStock(tx, itemId, item.currentStock));
    if (used) {
      throw new BusinessError(
        'Satuan item tidak dapat diganti karena item sudah punya mutasi stok atau stok. Buat item baru dengan satuan yang diinginkan.',
        ITEM_UNIT_IN_USE,
      );
    }
  }

  if (patch.isActive === false && item.isActive) {
    if ((await itemHoldsStock(tx, itemId, item.currentStock)) || (await openDeliveryLines(tx, itemId)) > 0) {
      throw new BusinessError(
        'Item tidak dapat dinonaktifkan selama masih memiliki stok (termasuk stok negatif) atau ada di Surat Jalan yang belum ditagih.',
        ITEM_HAS_STOCK,
      );
    }
  }

  if (patch.accountId !== undefined) await assertItemAccountChange(tx, itemId, patch.accountId);
}

/** Master rows that were switched off while they still hold stock (read-only report, e3-inactive-master-stock). */
export interface InactiveMasterFinding {
  kind: 'item' | 'warehouse';
  id: string;
  code: string;
  name: string;
  quantity: string;
  uninvoicedDeliveries: number;
}

export async function findInactiveMasterWithStock(db: Tx | PrismaClient): Promise<InactiveMasterFinding[]> {
  const [items, warehouses] = await Promise.all([
    db.inventoryItem.findMany({
      where: { isActive: false },
      select: { id: true, code: true, name: true, currentStock: true, stocks: { select: { currentStock: true } } },
    }),
    db.warehouse.findMany({
      where: { isActive: false },
      select: { id: true, code: true, name: true, stocks: { where: { currentStock: { not: 0 } }, select: { currentStock: true } } },
    }),
  ]);
  const findings: InactiveMasterFinding[] = [];
  for (const i of items) {
    const sj = await openDeliveryLines(db, i.id);
    const held = !i.currentStock.isZero() || i.stocks.some((s) => !s.currentStock.isZero());
    if (held || sj > 0) {
      findings.push({ kind: 'item', id: i.id, code: i.code, name: i.name, quantity: i.currentStock.toString(), uninvoicedDeliveries: sj });
    }
  }
  for (const w of warehouses) {
    if (w.stocks.length === 0) continue;
    const total = w.stocks.reduce((sum, s) => sum.plus(s.currentStock), new Prisma.Decimal(0));
    findings.push({ kind: 'warehouse', id: w.id, code: w.code, name: w.name, quantity: total.toString(), uninvoicedDeliveries: 0 });
  }
  return findings;
}
