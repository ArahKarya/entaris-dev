/** A world of consigned goods: two Customers, paddy, rice, bran and bags on accounts of their own, conversion at Rp 360 per kg of paddy. */
import type { PrismaClient } from '@prisma/client';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitProductionRunInTx, type SubmitProductionRunInput } from '../../services/productionRunSubmit';
import { ensureAdminRole } from './adminRole';
import { assertLedgerInvariant } from './ledgerInvariant';
import { inRollback } from './mcpHarness';
import { createCostStandard, mapProductionLeafAccounts, type StandardCostLine } from './productionFixture';
import { assertReportsAgree } from './reportFixture';
import type { Tx } from './routeHarness';
import { addItem, createSalesFlowWorld, type SalesFlowWorld } from './salesFlowFixture';

interface Named { id: string; name: string }

export interface ConsignmentWorld extends SalesFlowWorld {
  tx: Tx;
  customer: Named;
  customerB: Named;
  /** `item` is the paddy, on the raw account. */
  rice: Named; bran: Named; bag: Named;
  raw: string; finished: string; supporting: string; conversionId: string;
  conversion: StandardCostLine;
  day: (monthDay: string) => string;
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function leaf(tx: Tx, label: string): Promise<string> {
  return (await tx.account.create({ data: { name: `IT-KS ${label}`, accountNumber: `IT-KS-${label}-${tag()}`, accountType: 'ASSET', rootType: 'ASSET' } })).id;
}

/** Runs `fn`, then checks the stock of every item, the ledger and the reports against each other. Always rolled back. */
export function inConsignmentWorld(
  state: { tx: Tx | null; real: PrismaClient | null }, year: number, fn: (w: ConsignmentWorld) => Promise<void>,
): Promise<void> {
  return inRollback(state, async (tx) => {
    await ensureAdminRole(tx);
    const base = await createSalesFlowWorld(tx, year);
    const { cogs, conversion } = await mapProductionLeafAccounts(tx);
    const [finished, supporting] = [await leaf(tx, 'JADI'), await leaf(tx, 'PENDUKUNG')];
    const [rice, bran, bag] = [await addItem(tx, 'BERAS', finished), await addItem(tx, 'BEKATUL', finished), await addItem(tx, 'KARUNG', supporting)];
    await tx.inventoryItem.update({ where: { id: bag.id }, data: { unit: 'pcs' } });
    const customer = await tx.party.findUniqueOrThrow({ where: { id: base.customer.id }, select: { id: true, name: true } });
    const customerB = await tx.party.create({ data: { name: `IT-KS Customer B ${tag()}`, partyType: 'Both', isActive: true }, select: { id: true, name: true } });
    const w: ConsignmentWorld = {
      ...base, tx, accounts: { ...base.accounts, cogs }, customer, customerB, rice, bran, bag,
      raw: base.accounts.inventory.id, finished, supporting, conversionId: conversion.id,
      conversion: await createCostStandard(tx, { name: 'Konversi titipan', basis: 'InputQty', rate: 360 }),
      day: (monthDay) => `${year}-${monthDay}`,
    };
    await fn(w);
    const items = await tx.inventoryItem.findMany({
      where: { OR: [{ id: { in: [w.item.id, rice.id, bran.id, bag.id] } }, { baseItemId: { in: [w.item.id, rice.id, bran.id, bag.id] } }] }, select: { id: true },
    });
    await assertLedgerInvariant(tx, items.map((i) => i.id), { warehouses: true });
    await assertReportsAgree(tx, { day: `${year}-12-31`, fyStart: `${year}-01-01` });
  });
}

/** Goods of `owner` brought in on an STT Titipan. */
export async function receiveConsigned(
  w: ConsignmentWorld, input: { owner?: Named; item?: Named; qty: number; monthDay?: string; unit?: string; warehouseId?: string },
) {
  const { owner = w.customer, item = w.item, qty, monthDay = '03-01', unit = 'kg', warehouseId = w.warehouseA.id } = input;
  return submitGoodsReceiptInTx(w.tx, {
    date: w.day(monthDay), partyId: owner.id, isCustomerOwned: true,
    items: [{ inventoryItemId: item.id, warehouseId, itemName: item.name, quantity: qty, unit }],
  }, w.userId);
}

/** Our own goods bought at `price`. */
export async function receiveOwn(w: ConsignmentWorld, item: Named, qty: number, price: number, unit = 'kg') {
  return submitGoodsReceiptInTx(w.tx, {
    date: w.day('03-01'), partyId: w.supplier.id,
    items: [{ inventoryItemId: item.id, warehouseId: w.warehouseA.id, itemName: item.name, quantity: qty, unit, lockedUnitCost: price }],
  }, w.userId);
}

export const variantOf = (w: ConsignmentWorld, item: Named, owner: Named = w.customer) =>
  w.tx.inventoryItem.findFirstOrThrow({ where: { baseItemId: item.id, consignmentOwnerId: owner.id } });

/** The J19 run: 1.000 kg paddy of the owner and 40 own bags at Rp 1.000 into 650 kg rice, by-products as given. */
export async function tollBody(w: ConsignmentWorld, over: Partial<SubmitProductionRunInput> = {}): Promise<SubmitProductionRunInput> {
  return {
    date: w.day('03-05'), warehouseId: w.warehouseA.id, consignmentOwnerId: w.customer.id,
    inputs: [{ itemId: (await variantOf(w, w.item)).id, quantity: 1_000 }, { itemId: w.bag.id, quantity: 40 }],
    outputs: [{ itemId: w.rice.id, quantity: 650 }],
    costs: [w.conversion],
    ...over,
  };
}

export const runToll = async (w: ConsignmentWorld, over: Partial<SubmitProductionRunInput> = {}) =>
  (await submitProductionRunInTx(w.tx, await tollBody(w, over), w.userId))!;

export function returnConsigned(w: ConsignmentWorld, item: Named, qty: number, owner: Named = w.customer, monthDay = '03-10') {
  return submitDeliveryOrderInTx(w.tx, {
    date: w.day(monthDay), partyId: owner.id, noteType: 'CONSIGNMENT_RETURN',
    items: [{ inventoryItemId: item.id, warehouseId: w.warehouseA.id, itemName: item.name, quantity: qty, unit: 'kg' }],
  }, w.userId);
}

/** Debit minus credit per account of a journal; null when it does not exist. */
export async function journalOf(w: ConsignmentWorld, entryNumber: string): Promise<Record<string, number> | null> {
  const entry = await w.tx.journalEntry.findUnique({ where: { entryNumber }, include: { items: true } });
  if (!entry) return null;
  return entry.items.reduce<Record<string, number>>(
    (sum, l) => ({ ...sum, [l.accountId]: Math.round(((sum[l.accountId] ?? 0) + Number(l.debit) - Number(l.credit)) * 100) / 100 }), {},
  );
}
