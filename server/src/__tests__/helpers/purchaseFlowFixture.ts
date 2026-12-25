import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { findApSubledgerDiffs } from '../../services/ledger/arSubledgerCheck';
import { createFiscalYear } from './periodFixture';
import { mappedCashAccountId } from './systemAccountNumbers';

type Tx = Prisma.TransactionClient;

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

export interface PurchaseFlowWorld {
  year: number;
  fyId: string;
  userId: string;
  warehouse: { id: string };
  supplierA: { id: string; name: string };
  supplierB: { id: string; name: string };
  /** Leaf accounts: the item's inventory account, and COGS / PPV mapped to their roles inside the tx. */
  accounts: { inventory: { id: string }; cogs: { id: string }; ppv: { id: string } };
  /** An item kept in Kg on its own inventory account. */
  item: { id: string; name: string; unit: string };
}

async function leaf(tx: Tx, label: string, type: 'ASSET' | 'EXPENSE') {
  return tx.account.create({
    data: { name: `IT-PF ${label}`, accountNumber: `IT-PF-${label}-${tag()}`, accountType: type, rootType: type },
  });
}

async function mapRole(tx: Tx, role: string, accountId: string): Promise<void> {
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId } });
}

/**
 * Self-contained purchase-flow fixture (plan §2.10), built inside a rollback transaction: a fiscal
 * year, a warehouse, Supplier A and B, an item in Kg on its own leaf inventory account, and leaf
 * COGS and PURCHASE_PRICE_VARIANCE accounts mapped to their roles (a database may map COGS to a
 * group account, which posting refuses). Active PO approval rules are switched off so a PO is
 * ordered at once. Invalidate the system-account cache again once the transaction has rolled back.
 */
export async function createPurchaseFlowWorld(tx: Tx, year: number): Promise<PurchaseFlowWorld> {
  const fy = await createFiscalYear(tx, { year });
  const user = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const t = tag();
  const [inventory, cogs, ppv] = [await leaf(tx, 'INV', 'ASSET'), await leaf(tx, 'COGS', 'EXPENSE'), await leaf(tx, 'PPV', 'EXPENSE')];
  await mapRole(tx, 'COGS', cogs.id);
  await mapRole(tx, 'PURCHASE_PRICE_VARIANCE', ppv.id);
  systemAccounts.invalidateCache();
  await tx.approvalRule.updateMany({ where: { documentType: 'PurchaseOrder', isActive: true }, data: { isActive: false } });
  const warehouse = await tx.warehouse.create({ data: { code: `PF-${t}`, name: `PF ${t}` } });
  const supplierA = await tx.party.create({ data: { name: `IT-PF Supplier A ${t}`, partyType: 'Supplier', isActive: true } });
  const supplierB = await tx.party.create({ data: { name: `IT-PF Supplier B ${t}`, partyType: 'Supplier', isActive: true } });
  const item = await tx.inventoryItem.create({
    data: { code: `PF-${t}`, name: `Gabah PF ${t}`, unit: 'Kg', isActive: true, accountId: inventory.id },
  });
  return {
    year, fyId: fy.id, userId: user.id, warehouse,
    supplierA: { id: supplierA.id, name: supplierA.name }, supplierB: { id: supplierB.id, name: supplierB.name },
    accounts: { inventory, cogs, ppv }, item: { id: item.id, name: item.name, unit: item.unit },
  };
}

export interface PoLineInput {
  /** Defaults to the world's item; null = a PO line without an inventory item. */
  itemId?: string | null;
  qty: number;
  /** Defaults to the item's unit (Kg). */
  unit?: string;
  rate: number;
  /** Line discount in percent. */
  discount?: number;
  taxPct?: number;
}

/** An ordered (Submitted) PO through the real service, for Supplier A unless `partyId` is given. */
export async function orderPurchase(
  tx: Tx,
  w: PurchaseFlowWorld,
  input: { day: string; lines: PoLineInput[]; partyId?: string | null },
) {
  const po = await submitPurchaseOrderInTx(tx, {
    date: input.day,
    partyId: input.partyId === undefined ? w.supplierA.id : input.partyId,
    warehouseId: w.warehouse.id,
    items: input.lines.map((l) => ({
      inventoryItemId: l.itemId === undefined ? w.item.id : l.itemId,
      itemName: w.item.name, quantity: l.qty, unit: l.itemId === null ? l.unit ?? w.item.unit : w.item.unit,
      estimatedRate: l.rate, discount: l.discount ?? 0, taxPct: l.taxPct ?? 0,
    })),
  }, w.userId);
  if (po.status !== 'Submitted') throw new Error(`fixture PO ${po.poNumber} is ${po.status}, not Submitted`);
  // A new PO refuses another unit on a stock line (STOCK_UNIT_MISMATCH); an older one may still hold it.
  for (const l of input.lines.filter((line) => line.unit && line.itemId !== null)) {
    await tx.purchaseOrderItem.updateMany({
      where: { purchaseOrderId: po.id, inventoryItemId: l.itemId ?? w.item.id, quantity: l.qty, estimatedRate: l.rate },
      data: { unit: l.unit },
    });
  }
  const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: po.id }, orderBy: { id: 'asc' } });
  return { id: po.id, poNumber: po.poNumber, items };
}

export interface ReceiptLineInput {
  qty: number;
  /** Defaults to the world's item / warehouse / the item's unit. */
  itemId?: string;
  itemName?: string;
  warehouseId?: string;
  unit?: string;
  /** Provisional cost typed on the line; 0/undefined lets the service pick it (PO net price or average). */
  lockedUnitCost?: number;
  purchaseOrderItemId?: string | null;
}

/** An STT through the real service, from Supplier A unless `partyId` is given; returns its lines with their movements. */
export async function receiveGoods(
  tx: Tx,
  w: PurchaseFlowWorld,
  input: { day: string; lines: ReceiptLineInput[]; purchaseOrderId?: string | null; partyId?: string },
) {
  const stt = await submitGoodsReceiptInTx(tx, {
    date: input.day,
    partyId: input.partyId ?? w.supplierA.id,
    purchaseOrderId: input.purchaseOrderId ?? null,
    items: input.lines.map((l) => ({
      inventoryItemId: l.itemId ?? w.item.id, warehouseId: l.warehouseId ?? w.warehouse.id,
      itemName: l.itemName ?? w.item.name, quantity: l.qty, unit: l.unit ?? w.item.unit,
      lockedUnitCost: l.lockedUnitCost ?? 0, purchaseOrderItemId: l.purchaseOrderItemId ?? null,
    })),
  }, w.userId);
  const lines = await tx.goodsReceiptItem.findMany({
    where: { goodsReceiptId: stt.id }, include: { stockMovement: true }, orderBy: { stockMovement: { movementNumber: 'asc' } },
  });
  return { id: stt.id, sttNumber: stt.sttNumber, lines };
}

export interface InvoiceLineInput {
  goodsReceiptItemId: string;
  qty: number;
  rate: number;
  discount?: number;
  /** Rupiah off the line's DPP; not sent when undefined. */
  potonganItem?: number;
  /** Default the world's item / warehouse; null = sent without one (the service takes the STT's). */
  itemId?: string | null;
  warehouseId?: string | null;
  unit?: string;
  /** E5-R12: partial / final billing of the STT line; not sent when undefined (an old payload = final). */
  billingMode?: 'partial' | 'final' | null;
  /** Refaksi in kg (only a final billing may carry it); not sent when undefined. */
  refaksi?: number;
}

/** The create payload of a PI billing the given STT lines (no tax), from Supplier A unless `partyId` is given. */
export function invoicePayload(w: PurchaseFlowWorld, input: { day: string; lines: InvoiceLineInput[]; partyId?: string }) {
  return {
    date: input.day,
    partyId: input.partyId ?? w.supplierA.id,
    items: input.lines.map((l) => ({
      itemName: w.item.name,
      inventoryItemId: l.itemId === undefined ? w.item.id : l.itemId,
      warehouseId: l.warehouseId === undefined ? w.warehouse.id : l.warehouseId,
      quantity: l.qty, unit: l.unit ?? w.item.unit, rate: l.rate, discount: l.discount ?? 0, taxPct: 0, pphPct: 0,
      ...(l.potonganItem === undefined ? {} : { potonganItem: l.potonganItem }),
      ...(l.billingMode === undefined ? {} : { billingMode: l.billingMode }),
      ...(l.refaksi === undefined ? {} : { refaksi: l.refaksi }),
      goodsReceiptItemId: l.goodsReceiptItemId,
    })),
  };
}

/** A PI that bills the given STT lines through the real service (invoicePayload). */
export function invoiceReceipt(
  tx: Tx,
  w: PurchaseFlowWorld,
  input: { day: string; lines: InvoiceLineInput[]; partyId?: string },
) {
  return submitPurchaseInvoiceInTx(tx, invoicePayload(w, input), w.userId);
}

/**
 * Σ debit and Σ credit of the live lines of journal `entryNumber` on the account(s) mapped to a
 * system role (e.g. ACCRUED_PAYABLE, AP), as the services resolve it.
 */
export async function journalLinesByRole(tx: Tx, entryNumber: string, role: string): Promise<{ debit: Decimal; credit: Decimal }> {
  const mappings = await tx.systemAccountMapping.findMany({ where: { role }, select: { accountId: true } });
  const sum = await tx.journalItem.aggregate({
    where: { journalEntry: { entryNumber }, accountId: { in: mappings.map((m) => m.accountId) } },
    _sum: { debit: true, credit: true },
  });
  return { debit: new Decimal(sum._sum.debit?.toString() ?? 0), credit: new Decimal(sum._sum.credit?.toString() ?? 0) };
}

/**
 * A leaf expense account for purchase invoice service lines (E5-R10, PURCHASE_LINE_RULE), created in
 * the caller's transaction; `prepaid` makes it an ASSET account mapped to PREPAID_EXPENSE instead
 * (added next to any existing mapping of that multi-account role).
 */
export async function createPurchaseLineAccount(tx: Tx, opts: { prepaid?: boolean } = {}): Promise<{ id: string }> {
  if (!opts.prepaid) return leaf(tx, 'EXP', 'EXPENSE');
  const account = await leaf(tx, 'PRE', 'ASSET');
  await tx.systemAccountMapping.create({ data: { role: 'PREPAID_EXPENSE', accountId: account.id } });
  return account;
}

export interface ServiceLineInput {
  itemName: string;
  rate: number;
  quantity?: number;
  unit?: string;
  taxPct?: number;
  pphPct?: number;
  potonganItem?: number;
  timbanganDiterima?: number;
  /** Landed cost spread over the STT lines (needs STT lines on the invoice; read from 7.7a2 on). */
  isLandedCost?: boolean;
}

/**
 * A purchase invoice line without item and STT (a service, or goods by name only) booked to
 * `accountId`, which must pass PURCHASE_LINE_RULE (E5-R10): e.g. createPurchaseLineAccount.
 */
export function piServiceLine(accountId: string, line: ServiceLineInput) {
  const { quantity = 1, ...rest } = line;
  return { itemType: 'service' as const, quantity, ...rest, accountId };
}

/**
 * A Pay payment of `amount` from a cash account (1.1.x leaf) through the real service, from Supplier
 * A unless `partyId` is given: it settles the Supplier's oldest open invoices first (partial
 * payment of one invoice when it owes more).
 */
export async function payPurchaseInvoices(tx: Tx, w: PurchaseFlowWorld, input: { day: string; amount: number; partyId?: string }) {
  return submitPaymentInTx(tx, {
    date: input.day, partyId: input.partyId ?? w.supplierA.id, paymentType: 'Pay', accountId: await mappedCashAccountId(tx), amount: input.amount,
  }, w.userId);
}

/** Fails when the AP subledger of the given Suppliers differs from the GL (findApSubledgerDiffs). */
export async function assertApClean(tx: Tx, partyIds: readonly string[]): Promise<void> {
  const diffs = await findApSubledgerDiffs(tx, { partyIds: [...partyIds] });
  if (diffs.length === 0) return;
  throw new Error(`AP subledger differs from the GL:\n${diffs.map((d) => JSON.stringify(d)).join('\n')}`);
}
